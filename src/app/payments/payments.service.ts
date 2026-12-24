import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Payment, PaymentProvider, Prisma, UserRole } from "@prisma/client";
import { randomUUID } from "crypto";
import { PrismaService } from "../../prisma/prisma.service";
import { FlashConfig } from "./flash.config";
import { AdminPaymentsQuery } from "./admin-payments.dto";
import { FlashApiError, FlashOrder, FlashService } from "./flash.service";
import {
  approvalDates,
  record,
  toAmountCents,
  UPG_REVERSAL_TXN_TYPES,
  verifyFlashSignature,
  verifyUpgNotification,
} from "./payment-utils";
import { companyUpgMerchant, UpgConfig, UpgMerchant } from "./upg.config";
import { UpgApiError, UpgQr, UpgService, UpgTxnStatus } from "./upg.service";

export type PaymentActor = { id: number };
export type ApprovalInput = {
  value: string;
  startDate: string;
  endDate: string;
  documentNumber?: string;
};
type Target = { documentId: number; renewalId?: number };
/** Online gateways, in preference order when the client does not choose one. */
const PROVIDER_ORDER: PaymentProvider[] = ["UPG", "FLASH"];
/** Manual methods: the customer pays the company directly and sends proof for an admin to review. */
export const MANUAL_PROVIDERS = ["PAYMENT_LINK", "BANK_TRANSFER"] as const;
export type ManualProvider = (typeof MANUAL_PROVIDERS)[number];
const isManual = (provider: PaymentProvider): provider is ManualProvider =>
  (MANUAL_PROVIDERS as readonly string[]).includes(provider);
/** The company fields that decide which methods it offers. Selecting them explicitly overrides the global omit of the keys. */
const companyPaymentSelect = {
  id: true,
  paymentLink: true,
  bankName: true,
  accountNumber: true,
  upgEnabled: true,
  upgMerchantId: true,
  upgTerminalId: true,
  upgSecretKey: true,
  upgNotificationKey: true,
} satisfies Prisma.InsuranceCompanySelect;
type CompanyPayment = Prisma.InsuranceCompanyGetPayload<{
  select: typeof companyPaymentSelect;
}>;
export type PaymentMethodView = {
  provider: PaymentProvider;
  type: "QR" | "PAYMENT_LINK" | "MANUAL";
  requestToPay: boolean;
  /** PAYMENT_LINK: where the customer pays. */
  paymentLink?: string;
  /** BANK_TRANSFER: where the customer transfers. */
  bankName?: string;
  accountNumber?: string;
};
/** A UPG QR cannot be canceled at the gateway; it is released only after validity + this grace period is confirmed unpaid. */
const UPG_EXPIRY_GRACE_MS = 5 * 60 * 1000;
const UPG_R2P_COOLDOWN_MS = 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const adminDocumentSelect = {
  id: true,
  documentNumber: true,
  insuranceType: true,
  user: { select: { id: true, name: true, phone: true } },
  company: { select: { id: true, name: true } },
} satisfies Prisma.InsuranceDocumentSelect;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly r2pSentAt = new Map<string, number>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly flash: FlashService,
    private readonly config: FlashConfig,
    private readonly upgConfig: UpgConfig,
    private readonly upg: UpgService,
  ) {}

  enabledProviders(): PaymentProvider[] {
    return PROVIDER_ORDER.filter((provider) => this.providerEnabled(provider));
  }

  private providerEnabled(provider: PaymentProvider) {
    if (isManual(provider)) return true;
    return provider === "UPG" ? this.upgConfig.enabled : this.config.enabled;
  }

  /** Throws 503 when the provider's gateway is switched off or misconfigured. Manual methods have no gateway. */
  private assertGateway(provider: PaymentProvider) {
    if (provider === "UPG") this.upgConfig.settings;
    else if (provider === "FLASH") this.config.settings;
  }

  /** The identity stored on a new checkout: the company's UPG account, or the Flash integration. */
  private gateway(provider: PaymentProvider, company: CompanyPayment | null) {
    if (provider === "UPG") {
      const cfg = this.upgConfig.settings;
      const merchant = companyUpgMerchant(company);
      if (!merchant)
        throw new ServiceUnavailableException(
          "UPG payments are not set up for this company",
        );
      return { integrationId: merchant.identity, apiBaseUrl: cfg.baseUrl };
    }
    const cfg = this.config.settings;
    return { integrationId: cfg.integrationId, apiBaseUrl: cfg.baseUrl };
  }

  /** Payment methods one company offers, in the order the app shows them. */
  companyMethods(company: CompanyPayment | null): PaymentMethodView[] {
    const methods: PaymentMethodView[] = [];
    if (this.upgConfig.enabled && companyUpgMerchant(company))
      methods.push({ provider: "UPG", type: "QR", requestToPay: true });
    if (this.config.enabled)
      methods.push({
        provider: "FLASH",
        type: "PAYMENT_LINK",
        requestToPay: false,
      });
    if (company?.paymentLink)
      methods.push({
        provider: "PAYMENT_LINK",
        type: "MANUAL",
        requestToPay: false,
        paymentLink: company.paymentLink,
      });
    if (company?.bankName && company.accountNumber)
      methods.push({
        provider: "BANK_TRANSFER",
        type: "MANUAL",
        requestToPay: false,
        bankName: company.bankName,
        accountNumber: company.accountNumber,
      });
    return methods;
  }

  private async company(tx: Prisma.TransactionClient, companyId: number) {
    return tx.insuranceCompany.findUnique({
      where: { id: companyId },
      select: companyPaymentSelect,
    });
  }

  /**
   * The UPG account a checkout was created with: the company's own, or (for checkouts made before
   * per-company accounts) the platform account in .env. Null when neither matches any more.
   */
  private async upgMerchantFor(
    identity: string,
    companyId: number,
  ): Promise<UpgMerchant | null> {
    const own = companyUpgMerchant(await this.company(this.prisma, companyId));
    if (own?.identity === identity) return own;
    const platform = this.upgConfig.platformMerchant;
    if (platform?.identity === identity) return platform;
    return null;
  }

  /** Optional link to the app's own payment page (PAYMENT_PAGE_BASE_URL); independent of the gateway. */
  paymentPage(documentId: number, renewalId?: number) {
    const base = process.env.PAYMENT_PAGE_BASE_URL?.trim();
    if (!base) return null;
    const url = new URL(base);
    if (url.protocol !== "https:")
      throw new ServiceUnavailableException(
        "PAYMENT_PAGE_BASE_URL must use HTTPS",
      );
    url.searchParams.set("documentId", String(documentId));
    if (renewalId) url.searchParams.set("renewalId", String(renewalId));
    return url.toString();
  }

  methods() {
    return {
      methods: this.enabledProviders().map((provider) => ({
        provider,
        type: provider === "UPG" ? "QR" : "PAYMENT_LINK",
        requestToPay: provider === "UPG",
      })),
      // Refunds are handled outside the application; no refund API is exposed.
      refundsEnabled: false,
    };
  }

  /** Picks the online gateway for a checkout. Manual methods are paid with submitProof instead. */
  private resolveProvider(
    company: CompanyPayment | null,
    requested?: PaymentProvider,
  ) {
    if (requested && isManual(requested))
      throw new BadRequestException(
        "Send the payment proof for this method instead of a checkout",
      );
    if (requested && !this.providerEnabled(requested))
      throw new ServiceUnavailableException(
        `${requested} payments are disabled`,
      );
    const online: PaymentProvider[] = this.companyMethods(company)
      .map((method) => method.provider)
      .filter((provider) => !isManual(provider));
    if (requested) {
      if (!online.includes(requested))
        throw new ServiceUnavailableException(
          `${requested} payments are not set up for this company`,
        );
      return requested;
    }
    if (!online.length)
      throw new ServiceUnavailableException(
        "No online payment method is set up for this company",
      );
    return online[0];
  }

  private key(target: Target) {
    return target.renewalId
      ? `renewal:${target.renewalId}`
      : `document:${target.documentId}`;
  }

  private async actor(
    tx: Prisma.TransactionClient,
    actor: PaymentActor,
    admin = false,
  ) {
    if (!actor || !Number.isSafeInteger(actor.id))
      throw new UnauthorizedException();
    const user = await tx.user.findUnique({
      where: { id: actor.id },
      select: { id: true, role: true, active: true, deleted: true },
    });
    if (!user || !user.active || user.deleted)
      throw new UnauthorizedException();
    if (admin && user.role !== UserRole.ADMIN)
      throw new ForbiddenException(
        "Only admins can manage payments and approvals",
      );
    return user;
  }

  private async access(
    tx: Prisma.TransactionClient,
    doc: { userId: number; partnerId: number | null; salesId: number | null },
    actor: PaymentActor,
  ) {
    const user = await this.actor(tx, actor);
    if (
      user.role === UserRole.ADMIN ||
      doc.userId === user.id ||
      (user.role === UserRole.PARTNER && doc.partnerId === user.id) ||
      (user.role === UserRole.SALES && doc.salesId === user.id)
    )
      return;
    throw new ForbiddenException("This document does not belong to you");
  }

  private async locked<T>(
    documentId: number,
    run: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ id: number }>
      >`SELECT "id" FROM "InsuranceDocument" WHERE "id" = ${documentId} FOR UPDATE`;
      if (!rows.length) throw new NotFoundException("Document not found");
      return run(tx);
    });
  }

  async targetForRenewal(id: number): Promise<Target> {
    const renewal = await this.prisma.insuranceDocumentRenew.findUnique({
      where: { id },
      select: { insuranceDocumentId: true },
    });
    if (!renewal?.insuranceDocumentId)
      throw new NotFoundException("Renewal not found");
    return { documentId: renewal.insuranceDocumentId, renewalId: id };
  }

  /** Shared row lock prevents edits racing with approval or checkout creation. */
  async editUnapprovedDocument<T>(
    id: number,
    actor: PaymentActor,
    run: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return this.locked(id, async (tx) => {
      const doc = await tx.insuranceDocument.findUniqueOrThrow({
        where: { id },
      });
      await this.access(tx, doc, actor);
      if (doc.confirmed || doc.paid)
        throw new ConflictException(
          "Approved documents cannot be edited through this endpoint",
        );
      return run(tx);
    });
  }

  async approveDocument(id: number, input: ApprovalInput, actor: PaymentActor) {
    const amountCents = toAmountCents(input.value);
    const dates = approvalDates(input.startDate, input.endDate);

    if (!input.documentNumber?.trim())
      throw new BadRequestException("documentNumber is required");

    return this.locked(id, async (tx) => {
      await this.actor(tx, actor, true);
      const existing = await tx.insuranceDocument.findUniqueOrThrow({
        where: { id },
      });
      const same =
        existing.confirmed &&
        existing.approvedAmountCents === amountCents &&
        existing.documentNumber === input.documentNumber &&
        existing.startDate?.getTime() === dates.startDate.getTime() &&
        existing.endDate?.getTime() === dates.endDate.getTime();
      if (!same) {
        if (
          existing.paid ||
          (await tx.payment.findUnique({
            where: { activeKey: `document:${id}` },
          }))
        ) {
          throw new ConflictException(
            "Cancel the open payment (or reject its proof) before changing approval; paid approvals are immutable",
          );
        }
        await tx.insuranceDocument.update({
          where: { id },
          data: {
            confirmed: true,
            approvedAmountCents: amountCents,
            currency: "EGP",
            documentNumber: input.documentNumber,
            ...dates,
          },
        });
      }
      return {
        changed: !same,
        document: await tx.insuranceDocument.findUniqueOrThrow({
          where: { id },
          select: {
            id: true,
            userId: true,
            documentNumber: true,
            approvedAmountCents: true,
            currency: true,
            confirmed: true,
            paid: true,
            startDate: true,
            endDate: true,
            user: { select: { phone: true } },
          },
        }),
      };
    });
  }

  async approveRenewal(id: number, input: ApprovalInput, actor: PaymentActor) {
    const target = await this.targetForRenewal(id);
    const amountCents = toAmountCents(input.value);
    const dates = approvalDates(input.startDate, input.endDate);
    return this.locked(target.documentId, async (tx) => {
      await this.actor(tx, actor, true);
      const doc = await tx.insuranceDocument.findUniqueOrThrow({
        where: { id: target.documentId },
      });
      const renewal = await tx.insuranceDocumentRenew.findUniqueOrThrow({
        where: { id },
      });
      if (!doc.confirmed || !doc.paid)
        throw new ConflictException(
          "The original document must be approved and paid",
        );
      const same =
        renewal.confirmed &&
        renewal.approvedAmountCents === amountCents &&
        renewal.approvedStartDate?.getTime() === dates.startDate.getTime() &&
        renewal.approvedEndDate?.getTime() === dates.endDate.getTime();
      if (!same) {
        if (
          renewal.paid ||
          (await tx.payment.findUnique({
            where: { activeKey: this.key(target) },
          }))
        ) {
          throw new ConflictException(
            "Cancel the unpaid renewal checkout before changing approval",
          );
        }
        if (doc.endDate && dates.startDate < doc.endDate)
          throw new BadRequestException(
            "Renewal must start on or after the existing endDate",
          );
        if (
          await tx.insuranceDocumentRenew.findFirst({
            where: {
              insuranceDocumentId: doc.id,
              id: { not: id },
              confirmed: true,
              paid: false,
            },
          })
        )
          throw new ConflictException(
            "Another approved renewal is awaiting payment",
          );
        await tx.insuranceDocumentRenew.update({
          where: { id },
          data: {
            confirmed: true,
            approvedAmountCents: amountCents,
            currency: "EGP",
            approvedStartDate: dates.startDate,
            approvedEndDate: dates.endDate,
          },
        });
      }
      return {
        changed: !same,
        renewal: await tx.insuranceDocumentRenew.findUniqueOrThrow({
          where: { id },
        }),
        document: doc,
      };
    });
  }

  async assertDocumentAccess(id: number, actor: PaymentActor) {
    const doc = await this.prisma.insuranceDocument.findUnique({
      where: { id },
    });
    if (!doc) throw new NotFoundException("Document not found");
    await this.access(this.prisma, doc, actor);
    return doc;
  }

  private async targetRecord(tx: Prisma.TransactionClient, target: Target) {
    const doc = await tx.insuranceDocument.findUniqueOrThrow({
      where: { id: target.documentId },
      include: { user: { select: { phone: true } } },
    });
    const renewal = target.renewalId
      ? await tx.insuranceDocumentRenew.findUniqueOrThrow({
          where: { id: target.renewalId },
        })
      : null;
    if (renewal && renewal.insuranceDocumentId !== doc.id)
      throw new BadRequestException("Renewal/document mismatch");
    return { doc, obligation: renewal ?? doc, renewal };
  }

  async checkout(
    target: Target,
    actor: PaymentActor,
    requested?: PaymentProvider,
  ) {
    if (requested && !isManual(requested) && !this.providerEnabled(requested))
      throw new ServiceUnavailableException(
        `${requested} payments are disabled`,
      );
    const payment = await this.locked(target.documentId, async (tx) => {
      const { doc, obligation } = await this.targetRecord(tx, target);
      await this.access(tx, doc, actor);
      const company = await this.company(tx, doc.companyId);
      const provider = this.resolveProvider(company, requested);
      const gateway = this.gateway(provider, company);
      if (!obligation.confirmed || !obligation.approvedAmountCents)
        throw new ConflictException(
          "Admin must approve a final amount before payment",
        );
      if (obligation.paid) throw new ConflictException("Already paid");
      const active = await tx.payment.findUnique({
        where: { activeKey: this.key(target) },
      });
      if (
        await tx.payment.findFirst({
          where: {
            targetKey: this.key(target),
            status: "REVIEW",
            activeKey: null,
          },
        })
      ) {
        throw new ConflictException(
          "A previous payment requires review before another checkout",
        );
      }
      if (active) {
        if (isManual(active.provider))
          throw new ConflictException(
            "Your payment proof is under review",
          );
        if (requested && active.provider !== requested)
          throw new ConflictException(
            "Another payment method already has an open checkout; cancel it first",
          );
        return active;
      }
      return tx.payment.create({
        data: {
          id: randomUUID(),
          documentId: target.documentId,
          renewalId: target.renewalId,
          targetKey: this.key(target),
          activeKey: this.key(target),
          amountCents: obligation.approvedAmountCents,
          currency: obligation.currency,
          provider,
          integrationId: gateway.integrationId,
          apiBaseUrl: gateway.apiBaseUrl,
        },
      });
    });
    await this.synchronize(payment.id, true);
    return this.paymentView(
      await this.prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      }),
    );
  }

  async status(target: Target, actor: PaymentActor) {
    await this.assertDocumentAccess(target.documentId, actor);
    const { doc, obligation } = await this.targetRecord(this.prisma, target);
    const company = await this.company(this.prisma, doc.companyId);
    const payment = await this.prisma.payment.findFirst({
      where: { targetKey: this.key(target) },
      orderBy: { createdAt: "desc" },
    });
    return {
      confirmed: obligation.confirmed,
      paid: obligation.paid,
      amountCents: obligation.approvedAmountCents,
      currency: obligation.currency,
      payment: payment ? this.paymentView(payment) : null,
      methods: this.companyMethods(company),
    };
  }

  private paymentView(payment: Payment) {
    const expired =
      !!payment.expiresAt && payment.expiresAt.getTime() <= Date.now();
    const payable =
      payment.status === "PENDING" && !expired && !payment.cancelRequestedAt;
    return {
      id: payment.id,
      documentId: payment.documentId,
      renewalId: payment.renewalId,
      provider: payment.provider,
      status: payment.status,
      amountCents: payment.amountCents,
      currency: payment.currency,
      paymentLink:
        payable && payment.provider === "FLASH" ? payment.paymentLink : null,
      // UPG: ISO QR payload to render as a QR image (Tahweel / mVisa wallets).
      qrCode: payable && payment.provider === "UPG" ? payment.qrCode : null,
      canRequestToPay:
        payable &&
        payment.provider === "UPG" &&
        !!payment.providerReference &&
        !!payment.qrCode &&
        this.upgConfig.enabled,
      expiresAt: payment.expiresAt,
      expired,
      paidAt: payment.paidAt,
      cancellationPending:
        !!payment.cancelRequestedAt &&
        payment.status !== "CANCELED" &&
        !payment.paidAt,
      // Manual methods: what the customer sent and, if rejected, why.
      proofImage: payment.proofImage,
      proofReference: payment.proofReference,
      submittedAt: payment.submittedAt,
      reviewedAt: payment.reviewedAt,
      rejectionReason: payment.rejectionReason,
    };
  }

  async cancel(id: string, actor: PaymentActor) {
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw new NotFoundException("Payment not found");
    await this.assertDocumentAccess(payment.documentId, actor);
    if (payment.reviewReason)
      throw new ConflictException("Payment requires manual review");
    if (payment.paidAt)
      throw new ConflictException("A successful payment cannot be canceled");
    if (isManual(payment.provider)) {
      // Nothing is held at a gateway: a proof still waiting for review can simply be withdrawn.
      await this.locked(payment.documentId, async (tx) => {
        const current = await tx.payment.findUniqueOrThrow({ where: { id } });
        if (current.status !== "PENDING")
          throw new ConflictException("This proof was already reviewed");
        await tx.payment.update({
          where: { id },
          data: {
            status: "CANCELED",
            activeKey: null,
            providerStatus: "withdrawn",
          },
        });
      });
      return this.paymentView(
        await this.prisma.payment.findUniqueOrThrow({ where: { id } }),
      );
    }
    this.assertGateway(payment.provider);
    await this.prisma.payment.update({
      where: { id },
      data: { cancelRequestedAt: new Date(), nextCheckAt: new Date() },
    });
    await this.synchronize(id, false, true);
    return this.paymentView(
      await this.prisma.payment.findUniqueOrThrow({ where: { id } }),
    );
  }

  private webhookProblem(payment: Payment, body: Record<string, any>) {
    if (String(body.integrationId) !== payment.integrationId)
      return "INTEGRATION_MISMATCH";
    if (
      body.aggregatorOrderId !== payment.id ||
      (body.merchantOrderId && body.merchantOrderId !== payment.id)
    )
      return "ORDER_MISMATCH";
    if (
      !record(body.order) ||
      typeof body.order.id !== "string" ||
      !body.order.id ||
      (payment.flashOrderId && body.order.id !== payment.flashOrderId)
    )
      return "FLASH_ORDER_MISMATCH";
    if (
      body.order.amountCents !== payment.amountCents ||
      body.order.currency !== payment.currency
    )
      return "AMOUNT_OR_CURRENCY_MISMATCH";
    if (
      typeof body.status !== "string" ||
      typeof body.transactionId !== "string" ||
      !body.transactionId
    )
      return "INVALID_EVENT";
    if (
      body.status.toLowerCase() === "succeeded" &&
      body.paidAmountCents !== payment.amountCents
    )
      return "PAID_AMOUNT_MISMATCH";
    return null;
  }

  async webhook(body: unknown, signature: unknown) {
    const cfg = this.config.settings;

    const eventHash = verifyFlashSignature(
      body,
      signature,
      cfg.webhookSecret,
      cfg.indexedArrays,
    );

    if (!eventHash) throw new UnauthorizedException("Invalid Flash signature");

    if (!record(body) || typeof body.aggregatorOrderId !== "string")
      throw new BadRequestException("Missing aggregatorOrderId");

    const payment = await this.prisma.payment.findUnique({
      where: { id: body.aggregatorOrderId },
    });

    if (!payment || payment.provider !== "FLASH")
      throw new BadRequestException("Unknown payment");

    const problem = this.webhookProblem(payment, body);

    const event = await this.prisma.flashPaymentEvent.upsert({
      where: { eventHash },
      update: {},
      create: {
        eventHash,
        paymentId: payment.id,
        transactionId: String(body.transactionId ?? ""),
        status: String(body.status ?? "").toLowerCase(),
        payload: body as Prisma.InputJsonObject,
        state: problem ? "REJECTED" : "RECEIVED",
        lastError: problem,
      },
    });

    if (problem) throw new BadRequestException(problem);
    // Acknowledge only after durable storage. Failed processing is retried by the scheduler.
    if (event.state === "RECEIVED") await this.synchronize(payment.id);
    return { received: true };
  }

  /** A database lease coordinates API handlers and all scheduler replicas. No network I/O holds row locks. */
  async synchronize(id: string, allowCreate = false, cancel = false) {
    const token = randomUUID();
    const lease = await this.prisma.payment.updateMany({
      where: {
        id,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      },
      data: { leaseToken: token, leaseUntil: new Date(Date.now() + 120000) },
    });
    if (!lease.count) return;
    let provider: PaymentProvider = "FLASH";
    try {
      const payment = await this.prisma.payment.findUniqueOrThrow({
        where: { id },
        include: {
          document: { include: { user: { select: { phone: true } } } },
        },
      });
      provider = payment.provider;
      if (payment.reviewReason || isManual(payment.provider)) return;
      if (payment.provider === "UPG") {
        await this.synchronizeUpg(payment, token, allowCreate);
        return;
      }
      const cfg = this.config.settings;
      if (
        payment.integrationId !== cfg.integrationId ||
        payment.apiBaseUrl !== cfg.baseUrl
      )
        throw new Error("CONFIGURATION_MISMATCH");
      let order = await this.flash.getOrder(id);
      if (
        !order &&
        allowCreate &&
        !payment.flashOrderId &&
        payment.status === "CREATING"
      ) {
        try {
          order = await this.flash.createOrder({
            ...payment,
            phone: payment.document.user.phone,
          });
        } catch (error) {
          if (
            !(error instanceof FlashApiError) ||
            error.code !== "DUPLICATE_ORDER"
          )
            throw error;
          order = await this.flash.getOrder(id);
        }
      }
      if (!order) throw new Error("ORDER_NOT_FOUND_RETRY_SAME_ID");
      if (
        (cancel || payment.cancelRequestedAt) &&
        !["succeeded", "refunded", "canceled"].includes(
          order.status.toLowerCase(),
        )
      ) {
        order = await this.flash.cancelOrder(id);
      }
      await this.applyOrder(id, token, order);
    } catch (error) {
      const code =
        error instanceof FlashApiError || error instanceof UpgApiError
          ? error.code
          : error instanceof ServiceUnavailableException
            ? "GATEWAY_DISABLED"
            : error instanceof Error &&
                [
                  "CONFIGURATION_MISMATCH",
                  "ORDER_NOT_FOUND_RETRY_SAME_ID",
                ].includes(error.message)
              ? error.message
              : `${provider}_UNAVAILABLE`;
      await this.prisma.payment.updateMany({
        where: { id, leaseToken: token },
        data: { lastError: code },
      });
      this.logger.warn(`Payment ${id}: ${code}`); // Never log payloads, tokens, phone numbers, or upstream bodies.
    } finally {
      await this.prisma.payment.updateMany({
        where: { id, leaseToken: token },
        data: {
          leaseToken: null,
          leaseUntil: null,
          nextCheckAt: new Date(Date.now() + 60000),
        },
      });
    }
  }

  private async applyOrder(id: string, token: string, order: FlashOrder) {
    const snapshot = await this.prisma.payment.findUniqueOrThrow({
      where: { id },
    });
    return this.locked(snapshot.documentId, async (tx) => {
      // Fence the lease while applying changes: a new worker cannot take it mid-commit.
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE`;
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id },
        include: {
          events: {
            where: { state: { not: "REJECTED" }, status: "succeeded" },
          },
        },
      });
      if (payment.leaseToken !== token) return;
      const review = async (reason: string, permanent = false) => {
        await tx.payment.update({
          where: { id },
          data: {
            status: "REVIEW",
            lastError: reason,
            ...(permanent ? { reviewReason: reason } : {}),
          },
        });
        this.logger.warn(`Payment ${id}: review required (${reason})`);
      };
      if (
        order.aggregatorOrderId !== id ||
        (payment.flashOrderId && payment.flashOrderId !== order.id) ||
        order.amountCents !== payment.amountCents ||
        (order.currency !== undefined && order.currency !== payment.currency) ||
        (order.integrationId !== undefined &&
          String(order.integrationId) !== payment.integrationId)
      )
        return review("ORDER_DETAILS_MISMATCH");
      const status = order.status.toLowerCase();
      const signedSuccess = payment.events.some(
        (event) =>
          record(event.payload) &&
          !this.webhookProblem(payment, event.payload) &&
          (event.payload.order as any).id === order.id,
      );
      const data: Prisma.PaymentUpdateInput = {
        flashOrderId: order.id,
        providerStatus: status,
        lastError: null,
      };
      if (status === "succeeded") {
        if (payment.status === "CANCELED")
          return review("CANCELED_ORDER_REPORTED_SUCCESS", true);
        if (!order.currency && !signedSuccess)
          return review("CURRENCY_REQUIRES_SIGNED_WEBHOOK");
        if (!payment.paidAt) {
          const result = await this.settleObligation(tx, payment);
          if ("review" in result)
            return review(result.review, result.permanent);
          data.paidAt = result.paidAt;
        }
        data.status = "SUCCEEDED";
      } else if (payment.paidAt) {
        if (status === "refunded")
          return review("REFUND_REQUIRES_REVIEW", true);
        // Older/failed transactions must never undo a previously verified settlement.
        return;
      } else if (status === "canceled") {
        data.status = "CANCELED";
        data.activeKey = null;
        data.paymentLink = null;
      } else if (["pending", "processing"].includes(status)) {
        if (payment.status === "CANCELED")
          return review("CANCELED_ORDER_REOPENED", true);
        data.status = "PENDING";
        if (typeof order.paymentLink === "string") {
          const url = new URL(order.paymentLink);
          if (
            url.protocol !== "https:" ||
            url.username ||
            url.password ||
            !(
              url.hostname === "useflash.app" ||
              url.hostname.endsWith(".useflash.app")
            )
          )
            return review("UNEXPECTED_PAYMENT_LINK");
          data.paymentLink = url.toString();
        }
        if (
          order.createdAt &&
          Number.isSafeInteger(order.validityInSeconds) &&
          order.validityInSeconds > 0
        ) {
          const time =
            new Date(order.createdAt).getTime() +
            order.validityInSeconds * 1000;
          if (Number.isFinite(time)) data.expiresAt = new Date(time);
        }
      } else {
        return review(
          `ORDER_STATUS_${
            status
              .toUpperCase()
              .replace(/[^A-Z_]/g, "")
              .slice(0, 40) || "UNKNOWN"
          }`,
        );
      }
      await tx.payment.update({ where: { id }, data });
      // A success event may arrive before GET reflects settlement: retain it for retry.
      await tx.flashPaymentEvent.updateMany({
        where: {
          paymentId: id,
          state: "RECEIVED",
          status: {
            in:
              status === "succeeded"
                ? ["pending", "processing", "failed", "canceled", "succeeded"]
                : ["pending", "processing", "failed", "canceled"],
          },
        },
        data: { state: "PROCESSED", processedAt: new Date(), lastError: null },
      });
    });
  }

  /** Marks the approved document/renewal paid inside the caller's locked transaction. Shared by every provider. */
  private async settleObligation(
    tx: Prisma.TransactionClient,
    payment: Payment,
  ): Promise<{ paidAt: Date } | { review: string; permanent?: boolean }> {
    const { doc, obligation, renewal } = await this.targetRecord(tx, {
      documentId: payment.documentId,
      renewalId: payment.renewalId ?? undefined,
    });
    if (obligation.paid)
      return { review: "DUPLICATE_SUCCESS_REQUIRES_REVIEW", permanent: true };
    if (
      !obligation.confirmed ||
      obligation.approvedAmountCents !== payment.amountCents ||
      obligation.currency !== payment.currency
    )
      return { review: "APPROVAL_CHANGED" };
    const paidAt = new Date();
    if (renewal) {
      if (!renewal.approvedStartDate || !renewal.approvedEndDate)
        return { review: "RENEWAL_DATES_MISSING" };
      await tx.insuranceDocumentRenew.update({
        where: { id: renewal.id },
        data: { paid: true, paidAt },
      });
      await tx.insuranceDocument.update({
        where: { id: doc.id },
        data: {
          startDate: renewal.approvedStartDate,
          endDate: renewal.approvedEndDate,
        },
      });
    } else {
      await tx.insuranceDocument.update({
        where: { id: doc.id },
        data: { paid: true, paidAt },
      });
    }
    await tx.notification.create({
      data: {
        userId: doc.userId,
        title: "تم تأكيد الدفع",
        content: renewal
          ? `تم دفع وتجديد الوثيقة ${doc.documentNumber || doc.id}`
          : `تم دفع الوثيقة ${doc.documentNumber || doc.id}`,
      },
    });
    return { paidAt };
  }

  /** UPG: create the QR once, then confirm payment only through CheckTxnStatus (never from a notification body). */
  private async synchronizeUpg(
    payment: Payment & { document: { companyId: number } },
    token: string,
    allowCreate: boolean,
  ) {
    const cfg = this.upgConfig.settings;
    const merchant = await this.upgMerchantFor(
      payment.integrationId,
      payment.document.companyId,
    );
    if (!merchant || payment.apiBaseUrl !== cfg.baseUrl)
      throw new Error("CONFIGURATION_MISMATCH");
    if (!payment.providerReference) {
      if (payment.status !== "CREATING") return;
      // No QR was ever delivered, so nothing can be paid: a cancellation can be applied locally.
      if (payment.cancelRequestedAt)
        return this.applyUpg(payment.id, token, { release: true });
      if (!allowCreate) return;
      const qr = await this.upg.generateQr(merchant, {
        paymentId: payment.id,
        amountCents: payment.amountCents,
      });
      return this.applyUpg(payment.id, token, {
        qr,
        validityMinutes: cfg.validityMinutes,
      });
    }
    const status = await this.upg.checkStatus(
      merchant,
      payment.providerReference,
    );
    return this.applyUpg(payment.id, token, { status });
  }

  private async applyUpg(
    id: string,
    token: string,
    update:
      | { release: true }
      | { qr: UpgQr; validityMinutes: number }
      | { status: UpgTxnStatus },
  ) {
    const snapshot = await this.prisma.payment.findUniqueOrThrow({
      where: { id },
    });
    return this.locked(snapshot.documentId, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE`;
      const payment = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (payment.leaseToken !== token || payment.reviewReason) return;
      const review = async (reason: string, permanent = false) => {
        await tx.payment.update({
          where: { id },
          data: {
            status: "REVIEW",
            lastError: reason,
            ...(permanent ? { reviewReason: reason } : {}),
          },
        });
        this.logger.warn(`Payment ${id}: review required (${reason})`);
      };
      if ("release" in update) {
        if (payment.status === "CREATING" && !payment.providerReference)
          await tx.payment.update({
            where: { id },
            data: {
              status: "CANCELED",
              activeKey: null,
              providerStatus: "canceled",
              lastError: null,
            },
          });
        return;
      }
      if ("qr" in update) {
        if (payment.providerReference || payment.status !== "CREATING") return;
        await tx.payment.update({
          where: { id },
          data: {
            status: "PENDING",
            providerStatus: "qr_generated",
            providerReference: update.qr.systemReference,
            providerTxnId: update.qr.txnId,
            qrCode: update.qr.qrCode,
            expiresAt: new Date(Date.now() + update.validityMinutes * 60000),
            lastError: null,
          },
        });
        return;
      }
      const result = update.status;
      // The lookup was made with this QR's SystemReference, so the reply is about this QR.
      // Once paid, UPG may report the payment transaction's own SystemReference instead of
      // the QR's: that is expected, not a mismatch. MerchantReference must still be ours.
      if (
        result.merchantReference &&
        result.merchantReference.trim().toLowerCase() !==
          payment.id.toLowerCase()
      ) {
        this.logger.warn(
          `Payment ${id}: UPG MerchantReference ${result.merchantReference} does not match`,
        );
        return review("MERCHANT_REFERENCE_MISMATCH");
      }
      if (
        result.systemReference &&
        result.systemReference !== payment.providerReference
      )
        this.logger.log(
          `Payment ${id}: UPG reported transaction ${result.systemReference} for QR ${payment.providerReference}`,
        );
      const data: Prisma.PaymentUpdateInput = {
        providerStatus: result.isPaid ? "paid" : "unpaid",
        lastError: null,
      };
      if (result.isPaid) {
        // The QR encodes a fixed amount; a different reported amount is never accepted.
        if (
          result.amountCents !== null &&
          result.amountCents !== payment.amountCents
        )
          return review("PAID_AMOUNT_MISMATCH", true);
        if (payment.status === "CANCELED")
          return review("CANCELED_ORDER_REPORTED_SUCCESS", true);
        data.networkReference = result.networkReference;
        data.paidThrough = result.paidThrough;
        if (!payment.paidAt) {
          const settled = await this.settleObligation(tx, payment);
          if ("review" in settled)
            return review(settled.review, settled.permanent);
          data.paidAt = settled.paidAt;
        }
        data.status = "SUCCEEDED";
        data.qrCode = null;
      } else if (payment.paidAt) {
        return; // A verified settlement is never undone by a later lookup.
      } else if (
        payment.expiresAt &&
        payment.expiresAt.getTime() + UPG_EXPIRY_GRACE_MS <= Date.now()
      ) {
        // Expired and confirmed unpaid: release the obligation for a new checkout.
        data.status = "CANCELED";
        data.activeKey = null;
        data.qrCode = null;
        data.providerStatus = payment.cancelRequestedAt
          ? "canceled"
          : "expired";
      } else {
        if (payment.status === "CANCELED")
          return review("CANCELED_ORDER_REOPENED", true);
        data.status = "PENDING";
      }
      await tx.payment.update({ where: { id }, data });
      await tx.upgPaymentEvent.updateMany({
        where: { paymentId: id, state: "RECEIVED" },
        data: { state: "PROCESSED", processedAt: new Date(), lastError: null },
      });
    });
  }

  /** UPG notification service (§2.5). Authenticated by SecureHash; used only as a trigger to re-check status. */
  async upgNotification(body: unknown) {
    this.upgConfig.settings;
    if (!record(body)) throw new UnauthorizedException("Invalid UPG signature");
    // Every company has its own merchant: find whose account this is, then check its signature.
    const merchant = await this.notificationMerchant(
      String(body.MerchantId ?? "").trim(),
      String(body.TerminalId ?? "").trim(),
    );
    if (!merchant) throw new BadRequestException("MERCHANT_MISMATCH");
    const eventHash = verifyUpgNotification(body, merchant.notificationKey);
    if (!eventHash) throw new UnauthorizedException("Invalid UPG signature");
    const systemReference =
      (typeof body.SystemReference === "number" ||
        typeof body.SystemReference === "string") &&
      /^\d{1,10}$/.test(String(body.SystemReference)) &&
      Number(body.SystemReference) > 0
        ? String(Number(body.SystemReference))
        : null;
    const merchantReference =
      typeof body.MerchantReference === "string" &&
      UUID.test(body.MerchantReference.trim())
        ? body.MerchantReference.trim()
        : null;
    const txnType = /^\d{1,2}$/.test(String(body.TxnType ?? ""))
      ? Number(body.TxnType)
      : null;
    const match: Prisma.PaymentWhereInput[] = [];
    if (systemReference) match.push({ providerReference: systemReference });
    if (merchantReference) match.push({ id: merchantReference });
    const payment = match.length
      ? await this.prisma.payment.findFirst({
          where: {
            provider: "UPG",
            integrationId: merchant.identity,
            OR: match,
          },
        })
      : null;
    const event = await this.prisma.upgPaymentEvent.upsert({
      where: { eventHash },
      update: {},
      create: {
        eventHash,
        paymentId: payment?.id,
        systemReference,
        txnType,
        payload: body as Prisma.InputJsonObject,
        state: payment ? "RECEIVED" : "REJECTED",
        lastError: payment ? null : "UNKNOWN_PAYMENT",
      },
    });
    if (payment && event.state === "RECEIVED") {
      if (txnType !== null && UPG_REVERSAL_TXN_TYPES.has(txnType)) {
        // Refunds/reversals are never initiated here. Any reported one stops automation for manual review.
        await this.locked(payment.documentId, async (tx) => {
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              status: "REVIEW",
              reviewReason: "REFUND_REQUIRES_REVIEW",
              lastError: "REFUND_REQUIRES_REVIEW",
            },
          });
          await tx.upgPaymentEvent.update({
            where: { id: event.id },
            data: { state: "PROCESSED", processedAt: new Date() },
          });
        });
        this.logger.warn(
          `Payment ${payment.id}: review required (REFUND_REQUIRES_REVIEW)`,
        );
      } else {
        await this.synchronize(payment.id);
      }
    }
    return { Message: "Approved", Success: true };
  }

  /** The account a notification is for: a company's UPG merchant, or the legacy platform one. */
  private async notificationMerchant(merchantId: string, terminalId: string) {
    if (!merchantId || !terminalId) return null;
    const companies = await this.prisma.insuranceCompany.findMany({
      where: { upgMerchantId: merchantId, upgTerminalId: terminalId },
      select: companyPaymentSelect,
      take: 5,
    });
    for (const company of companies) {
      const merchant = companyUpgMerchant(company);
      if (merchant) return merchant;
    }
    const platform = this.upgConfig.platformMerchant;
    return platform?.merchantId === merchantId &&
      platform.terminalId === terminalId
      ? platform
      : null;
  }

  /** Sends a Tahweel Request-to-Pay for an existing, unexpired UPG QR (§2.3.3). */
  async requestToPay(
    id: string,
    input: { mobileNumber?: string },
    actor: PaymentActor,
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        document: { include: { user: { select: { phone: true } } } },
      },
    });
    if (!payment) throw new NotFoundException("Payment not found");
    await this.assertDocumentAccess(payment.documentId, actor);
    if (payment.provider !== "UPG")
      throw new BadRequestException(
        "Request to pay is only available for UPG payments",
      );
    this.upgConfig.settings;
    const merchant = await this.upgMerchantFor(
      payment.integrationId,
      payment.document.companyId,
    );
    if (!merchant)
      throw new ServiceUnavailableException(
        "UPG payments are not set up for this company",
      );
    if (
      !this.paymentView(payment).canRequestToPay ||
      payment.reviewReason ||
      !payment.providerReference ||
      !payment.qrCode
    )
      throw new ConflictException("This payment cannot receive a request");
    let mobile = String(
      input.mobileNumber ?? payment.document.user.phone ?? "",
    ).replace(/[\s-]/g, "");
    if (mobile.startsWith("+")) mobile = mobile.slice(1);
    if (/^20\d{10}$/.test(mobile)) mobile = `0${mobile.slice(2)}`;
    if (!/^\d{9,14}$/.test(mobile))
      throw new BadRequestException("A valid wallet mobile number is required");
    const last = this.r2pSentAt.get(id) ?? 0;
    if (Date.now() - last < UPG_R2P_COOLDOWN_MS)
      throw new HttpException(
        "Please wait before sending another request",
        429,
      );
    this.r2pSentAt.set(id, Date.now());
    try {
      await this.upg.requestToPay(merchant, {
        paymentId: payment.id,
        systemReference: payment.providerReference,
        txnId: payment.providerTxnId ?? payment.providerReference,
        qrCode: payment.qrCode,
        mobileNumber: mobile,
      });
    } catch (error) {
      this.r2pSentAt.delete(id);
      const code =
        error instanceof UpgApiError ? error.code : "UPG_UNAVAILABLE";
      this.logger.warn(`Payment ${id}: request to pay failed (${code})`);
      throw new BadGatewayException("UPG could not send the payment request");
    }
    return {
      sent: true,
      mobileNumber: `${"*".repeat(Math.max(0, mobile.length - 4))}${mobile.slice(-4)}`,
    };
  }

  /**
   * Bank transfer / payment link: the customer has paid the company directly and sends a screenshot
   * and/or the transaction number. Nothing is settled until an admin approves it.
   */
  async submitProof(
    target: Target,
    actor: PaymentActor,
    input: {
      method: PaymentProvider;
      reference?: string | null;
      image?: string | null;
    },
  ) {
    if (!isManual(input.method))
      throw new BadRequestException(
        "Proof is only sent for bank transfers and payment links",
      );
    const reference = input.reference?.trim() || null;
    const image = input.image || null;
    if (!reference && !image)
      throw new BadRequestException(
        "Send the transfer screenshot or the transaction number",
      );
    if (reference && reference.length > 100)
      throw new BadRequestException("The transaction number is too long");
    const payment = await this.locked(target.documentId, async (tx) => {
      const { doc, obligation, renewal } = await this.targetRecord(tx, target);
      await this.access(tx, doc, actor);
      if (!obligation.confirmed || !obligation.approvedAmountCents)
        throw new ConflictException(
          "Admin must approve a final amount before payment",
        );
      if (obligation.paid) throw new ConflictException("Already paid");
      const company = await this.company(tx, doc.companyId);
      if (
        !this.companyMethods(company).some(
          (method) => method.provider === input.method,
        )
      )
        throw new BadRequestException(
          "This company does not accept this payment method",
        );
      if (
        await tx.payment.findFirst({
          where: {
            targetKey: this.key(target),
            status: "REVIEW",
            activeKey: null,
          },
        })
      )
        throw new ConflictException(
          "A previous payment requires review before another checkout",
        );
      const active = await tx.payment.findUnique({
        where: { activeKey: this.key(target) },
      });
      if (active)
        throw new ConflictException(
          isManual(active.provider)
            ? "Your payment proof is under review"
            : "An online payment is still open for this policy; wait until it expires",
        );
      // Older dashboard screens read the proof from the document / renewal itself.
      if (renewal)
        await tx.insuranceDocumentRenew.update({
          where: { id: renewal.id },
          data: { paidKey: reference, paidImage: image },
        });
      else
        await tx.insuranceDocument.update({
          where: { id: doc.id },
          data: { paidKey: reference, paidImage: image },
        });
      return tx.payment.create({
        data: {
          id: randomUUID(),
          documentId: target.documentId,
          renewalId: target.renewalId,
          targetKey: this.key(target),
          activeKey: this.key(target),
          amountCents: obligation.approvedAmountCents,
          currency: obligation.currency,
          provider: input.method,
          integrationId: `company:${doc.companyId}`,
          apiBaseUrl: "manual",
          status: "PENDING",
          providerStatus: "submitted",
          proofImage: image,
          proofReference: reference,
          submittedAt: new Date(),
        },
      });
    });
    return this.paymentView(payment);
  }

  /** Admin confirmed the money arrived in the company's account: settle the policy or renewal. */
  async adminApprove(id: string, actor: PaymentActor) {
    const admin = await this.actor(this.prisma, actor, true);
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (!isManual(payment.provider))
      throw new BadRequestException(
        "Only bank transfer and payment link proofs are approved by hand",
      );
    await this.locked(payment.documentId, async (tx) => {
      const current = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (current.status !== "PENDING")
        throw new ConflictException("This proof was already reviewed");
      const settled = await this.settleObligation(tx, current);
      if ("review" in settled)
        throw new ConflictException(
          settled.review === "APPROVAL_CHANGED"
            ? "The approved amount changed after this proof was sent; reject it and ask for a new one"
            : settled.review === "DUPLICATE_SUCCESS_REQUIRES_REVIEW"
              ? "This policy is already paid"
              : settled.review,
        );
      await tx.payment.update({
        where: { id },
        data: {
          status: "SUCCEEDED",
          paidAt: settled.paidAt,
          providerStatus: "approved",
          reviewedAt: new Date(),
          reviewedById: admin.id,
          lastError: null,
        },
      });
    });
    return this.adminDetail(id, actor);
  }

  /** The proof does not match a transfer: the customer is told why and can send a new one. */
  async adminReject(id: string, reason: string, actor: PaymentActor) {
    const admin = await this.actor(this.prisma, actor, true);
    const text = reason?.trim();
    if (!text) throw new BadRequestException("A reason is required");
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (!isManual(payment.provider))
      throw new BadRequestException(
        "Only bank transfer and payment link proofs are rejected by hand",
      );
    await this.locked(payment.documentId, async (tx) => {
      const current = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (current.status !== "PENDING")
        throw new ConflictException("This proof was already reviewed");
      const { doc } = await this.targetRecord(tx, {
        documentId: current.documentId,
        renewalId: current.renewalId ?? undefined,
      });
      await tx.payment.update({
        where: { id },
        data: {
          status: "CANCELED",
          activeKey: null,
          providerStatus: "rejected",
          rejectionReason: text.slice(0, 500),
          reviewedAt: new Date(),
          reviewedById: admin.id,
        },
      });
      await tx.notification.create({
        data: {
          userId: doc.userId,
          title: "تم رفض إثبات الدفع",
          content: `وثيقة ${doc.documentNumber || doc.id}: ${text.slice(0, 300)}`,
        },
      });
    });
    return this.adminDetail(id, actor);
  }

  async listReview(actor: PaymentActor) {
    await this.actor(this.prisma, actor, true);
    return this.prisma.payment.findMany({
      where: { status: "REVIEW" },
      orderBy: { updatedAt: "desc" },
      take: 100,
      select: {
        id: true,
        documentId: true,
        renewalId: true,
        provider: true,
        providerReference: true,
        amountCents: true,
        currency: true,
        providerStatus: true,
        flashOrderId: true,
        paidAt: true,
        lastError: true,
        reviewReason: true,
        updatedAt: true,
      },
    });
  }

  private adminPaymentView(payment: Payment) {
    return {
      ...this.paymentView(payment),
      providerStatus: payment.providerStatus,
      flashOrderId: payment.flashOrderId,
      providerReference: payment.providerReference,
      networkReference: payment.networkReference,
      paidThrough: payment.paidThrough,
      lastError: payment.lastError,
      reviewReason: payment.reviewReason,
      createdAt: payment.createdAt,
      updatedAt: payment.updatedAt,
      cancelRequestedAt: payment.cancelRequestedAt,
      canCancel:
        !isManual(payment.provider) &&
        this.providerEnabled(payment.provider) &&
        !payment.paidAt &&
        !payment.reviewReason &&
        payment.status !== "CANCELED" &&
        !payment.cancelRequestedAt,
      canSync:
        !isManual(payment.provider) &&
        this.providerEnabled(payment.provider) &&
        !payment.reviewReason,
      // Manual methods: the admin checks the proof against the company's account.
      canReview: isManual(payment.provider) && payment.status === "PENDING",
    };
  }

  async adminList(query: AdminPaymentsQuery, actor: PaymentActor) {
    await this.actor(this.prisma, actor, true);
    const { page = 1, size = 20 } = query;
    const search = query.search?.trim();
    const where: Prisma.PaymentWhereInput = {
      status: query.needsReview ? "PENDING" : query.status,
      provider: query.needsReview
        ? { in: [...MANUAL_PROVIDERS] }
        : query.provider,
      documentId: query.documentId,
      renewalId: query.renewalId,
      AND:
        query.type === "document"
          ? [{ renewalId: null }]
          : query.type === "renewal"
            ? [{ renewalId: { not: null } }]
            : undefined,
      ...(search
        ? {
            OR: [
              { id: { contains: search, mode: "insensitive" } },
              { flashOrderId: { contains: search, mode: "insensitive" } },
              { providerReference: { contains: search } },
              {
                proofReference: { contains: search, mode: "insensitive" },
              },
              {
                document: {
                  documentNumber: { contains: search, mode: "insensitive" },
                },
              },
              {
                document: {
                  user: { name: { contains: search, mode: "insensitive" } },
                },
              },
              { document: { user: { phone: { contains: search } } } },
            ],
          }
        : {}),
    };
    const [rows, groups, awaitingReview] = await this.prisma.$transaction(
      async (tx) => {
        const groups = await tx.payment.groupBy({
          by: ["status"],
          where,
          _count: { _all: true },
        });
        const awaitingReview = await tx.payment.count({
          where: { provider: { in: [...MANUAL_PROVIDERS] }, status: "PENDING" },
        });
        const rows = await tx.payment.findMany({
          where,
          skip: (page - 1) * size,
          take: size,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          include: { document: { select: adminDocumentSelect } },
        });
        return [rows, groups, awaitingReview] as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const counts = {
      CREATING: 0,
      PENDING: 0,
      SUCCEEDED: 0,
      CANCELED: 0,
      REVIEW: 0,
    };
    for (const group of groups) counts[group.status] = group._count._all;
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    return {
      data: rows.map((payment) => ({
        ...this.adminPaymentView(payment),
        document: payment.document,
      })),
      total,
      page,
      size,
      totalPages: Math.ceil(total / size),
      counts,
      awaitingReview,
      paymentsEnabled: this.enabledProviders().length > 0,
      methods: this.enabledProviders(),
    };
  }

  async adminDetail(id: string, actor: PaymentActor) {
    await this.actor(this.prisma, actor, true);
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        document: { select: adminDocumentSelect },
        renewal: {
          select: { id: true, approvedStartDate: true, approvedEndDate: true },
        },
        _count: { select: { events: true, upgEvents: true } },
        upgEvents: {
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
          take: 50,
          select: {
            id: true,
            systemReference: true,
            txnType: true,
            state: true,
            lastError: true,
            receivedAt: true,
            processedAt: true,
          },
        },
        events: {
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
          take: 50,
          // Raw payloads can contain personal data; the dashboard only needs audit metadata.
          select: {
            id: true,
            transactionId: true,
            status: true,
            state: true,
            lastError: true,
            receivedAt: true,
            processedAt: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException("Payment not found");
    const upgEvents = payment.upgEvents.map((event) => ({
      id: event.id,
      transactionId: event.systemReference ?? "—",
      status:
        event.txnType !== null && UPG_REVERSAL_TXN_TYPES.has(event.txnType)
          ? "refunded"
          : "notified",
      state: event.state,
      lastError: event.lastError,
      receivedAt: event.receivedAt,
      processedAt: event.processedAt,
    }));
    return {
      ...this.adminPaymentView(payment),
      document: payment.document,
      renewal: payment.renewal,
      events: [...payment.events, ...upgEvents]
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
        .slice(0, 50),
      eventCount: payment._count.events + payment._count.upgEvents,
    };
  }

  async adminSync(id: string, actor: PaymentActor) {
    await this.actor(this.prisma, actor, true);
    const payment = await this.prisma.payment.findUnique({ where: { id } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (payment.reviewReason)
      throw new ConflictException("Payment requires manual review");
    if (isManual(payment.provider))
      throw new BadRequestException(
        "Manual payments are approved or rejected, not synced",
      );
    this.assertGateway(payment.provider);
    await this.synchronize(id, payment.status === "CREATING");
    return this.adminDetail(id, actor);
  }

  async reconcileDue() {
    const providers = this.enabledProviders();
    if (!providers.length) return;
    const due = await this.prisma.payment.findMany({
      where: {
        provider: { in: providers },
        reviewReason: null,
        nextCheckAt: { lte: new Date() },
        OR: [
          { status: { in: ["CREATING", "PENDING", "REVIEW"] } },
          { events: { some: { state: "RECEIVED" } } },
          { upgEvents: { some: { state: "RECEIVED" } } },
        ],
      },
      orderBy: { nextCheckAt: "asc" },
      take: 25,
    });
    for (const payment of due)
      await this.synchronize(payment.id, payment.status === "CREATING");
  }
}
