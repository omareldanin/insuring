import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Logger,
  ForbiddenException,
} from "@nestjs/common";
import { PrismaService } from "src/prisma/prisma.service";
import {
  createCarDocumentDto,
  CreateGroupHealthDocDto,
  createHealthDocumentDto,
  createLifeDocumentDto,
  CreateRefundDto,
  CreateRenewDto,
  documentSelect,
  updateDocument,
  UpdateRefundDto,
  UpdateRenewDto,
  REFUND_STATUSES,
  RefundStatus,
} from "./document.dto";
import { InsuranceTypeEnum, Prisma } from "@prisma/client";
import { NotificationService } from "../notification/notification.service";
import { EmailService } from "../email/email.service";
import { LoggedInUserType } from "../auth/auth.dto";
import { confirmDoc, confirmRefund } from "../lib/confirm_doc";
import { UpdateDocumentDto } from "./update-document.dto";
import { promises as fs } from "fs";
import { join } from "path";
import { PaymentsService } from "../payments/payments.service";
import { ConfirmRenewalDto } from "./document.dto";

/** Lifecycle filter used by the dashboard documents list. */
export const DOCUMENT_STATUSES = [
  "awaiting_approval",
  "awaiting_payment",
  "active",
  "expiring",
  "expired",
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
const EXPIRING_DAYS = 30;

function documentStatusWhere(
  status: DocumentStatus,
  now: Date,
): Prisma.InsuranceDocumentWhereInput {
  const soon = new Date(now.getTime() + EXPIRING_DAYS * 86400000);
  switch (status) {
    case "awaiting_approval":
      return { confirmed: false, paid: false };
    case "awaiting_payment":
      return { confirmed: true, paid: false };
    case "active":
      // Excludes "expiring" so the five statuses never overlap.
      return { paid: true, OR: [{ endDate: null }, { endDate: { gt: soon } }] };
    case "expiring":
      return { paid: true, endDate: { gte: now, lte: soon } };
    case "expired":
      return { paid: true, endDate: { lt: now } };
  }
}

export const RENEWAL_STATUSES = [
  "awaiting_approval",
  "awaiting_payment",
  "paid",
] as const;
export type RenewalStatus = (typeof RENEWAL_STATUSES)[number];

function renewalStatusWhere(
  status: RenewalStatus,
): Prisma.InsuranceDocumentRenewWhereInput {
  if (status === "awaiting_approval") return { confirmed: false, paid: false };
  if (status === "awaiting_payment") return { confirmed: true, paid: false };
  return { paid: true };
}

/** Which documents a user may list: admins all, partners/sales their own, clients their own. */
function documentScope(
  actor: LoggedInUserType,
  userId?: number,
): Prisma.InsuranceDocumentWhereInput {
  switch (actor.role) {
    case "ADMIN":
      return userId ? { userId } : {};
    case "PARTNER":
      return { partnerId: actor.id };
    case "SALES":
      return { salesId: actor.id };
    default:
      return { userId: actor.id };
  }
}

/** Customer name, phone or document number. */
function documentSearch(search: string): Prisma.InsuranceDocumentWhereInput {
  return {
    OR: [
      { user: { name: { contains: search, mode: "insensitive" } } },
      { user: { phone: { contains: search } } },
      { documentNumber: { contains: search, mode: "insensitive" } },
    ],
  };
}

@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);
  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationService,
    private emailService: EmailService,
    private payments: PaymentsService,
  ) {}
  // turns a multer file into the stored relative path
  private filePath(file?: Express.Multer.File): string | undefined {
    return file ? `/uploads/documents/${file.filename}` : undefined;
  }

  buildPaymentMessageAr(company: {
    paymentType: string | null;
    paymentLink: string | null;
    bankName: string | null;
    accountNumber: string | null;
  }): string {
    if (company.paymentType === "PAYMENT_LINK" && company.paymentLink) {
      return `يرجى إتمام الدفع عبر الرابط التالي: ${company.paymentLink}`;
    }

    if (
      company.paymentType === "BANK_ACCOUNT" &&
      company.bankName &&
      company.accountNumber
    ) {
      return `يرجى التحويل على الحساب البنكي التالي:\nالبنك: ${company.bankName}\nرقم الحساب: ${company.accountNumber}`;
    }

    return "سيتم التواصل معك لاحقاً بخصوص طريقة الدفع.";
  }

  async createCarDocument(
    data: createCarDocumentDto,
    loggedInUser: LoggedInUserType,
  ) {
    let userId = loggedInUser.id;
    let partnerId: number | undefined = undefined;
    let salesId: number | undefined = undefined;

    const rule = await this.prisma.carRules.findUnique({
      where: {
        id: data.ruleId,
      },
      include: {
        insuranceCompany: true,
      },
    });

    if (!rule) {
      throw new NotFoundException("rule not found");
    }

    const carYear = await this.prisma.carYear.findUnique({
      where: {
        id: data.carYearId,
      },
      select: {
        id: true,
        year: true,
        model: {
          select: {
            name: true,
            make: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    });

    if (!carYear) {
      throw new NotFoundException("car not found");
    }

    let finalPrice = (data.price * rule.persitage) / 100;

    if (loggedInUser.role === "PARTNER" || loggedInUser.role === "SALES") {
      const user = await this.prisma.user.findFirst({
        where: {
          phone: data.phone,
        },
      });

      if (!user) {
        throw new NotFoundException("user not found");
      }

      userId = user.id;

      if (loggedInUser.role === "PARTNER") {
        partnerId = loggedInUser.id;
      } else {
        const user = await this.prisma.user.findUnique({
          where: {
            id: loggedInUser.id,
          },
          select: {
            createdByPartnerId: true,
          },
        });
        partnerId = user.createdByPartnerId;
        salesId = loggedInUser.id;
      }
    }

    if (data.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: { id: data.offerId },
      });

      if (!offer) throw new NotFoundException("Offer not found");

      const discountAmount = (finalPrice * offer.discount) / 100;

      finalPrice = finalPrice - discountAmount;
    }

    const document = await this.prisma.insuranceDocument.create({
      data: {
        insuranceType: "CAR",
        paid: false,
        userId: userId,
        planId: rule.planId,
        companyId: rule.insuranceCompanyId,
        offerId: data.offerId,
        partnerId,
        salesId,
      },
    });

    await this.prisma.insuranceDocumentCarInfo.create({
      data: {
        persitage: rule.persitage,
        price: data.price,
        finalPrice: finalPrice,
        ruleId: data.ruleId,
        carYearId: data.carYearId,
        insuranceDocumentId: document.id,
        idImage: data.idFile,
        carLicence: data.carLicenseFile,
        driveLicence: data.driveLicenseFile,
      },
    });

    if (rule.insuranceCompany?.email) {
      try {
        await this.emailService.sendCompanyDocumentEmail(
          rule.insuranceCompany.email,
          {
            documentId: document.id,
            price: data.price,
            finalPrice,
            carYear: `${carYear.model.make.name} - ${carYear.model.name} - ${carYear.year.toString()}`,
            idImage: data.idFile,
            carLicence: data.carLicenseFile,
            driveLicence: data.driveLicenseFile,
          },
        );
      } catch (error) {
        console.log(error);
      }
    }
    return document;
  }

  async createLifeDocument(data: createLifeDocumentDto, userId: number) {
    const rule = await this.prisma.lifeRules.findUnique({
      where: {
        id: data.ruleId,
      },
      include: {
        insuranceCompany: true,
      },
    });

    if (!rule) {
      throw new NotFoundException("rule not found");
    }

    let finalPrice = (data.price * rule.persitage) / 100;

    if (data.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: { id: data.offerId },
      });

      if (!offer) throw new NotFoundException("Offer not found");

      const discountAmount = (finalPrice * offer.discount) / 100;

      finalPrice = finalPrice - discountAmount;
    }

    const document = await this.prisma.insuranceDocument.create({
      data: {
        insuranceType: "LIFE",
        userId: userId,
        planId: rule.planId,
        companyId: rule.insuranceCompanyId,
        offerId: data.offerId,
      },
    });

    await this.prisma.insuranceDocumentLifeInfo.create({
      data: {
        persitage: rule.persitage,
        price: data.price,
        finalPrice: finalPrice,
        ruleId: data.ruleId,
        insuranceDocumentId: document.id,
        idImage: data.idFile,
      },
    });

    if (rule.insuranceCompany?.email) {
      try {
        await this.emailService.sendLifeDocumentEmail(
          rule.insuranceCompany.email,
          {
            documentId: document.id,
            price: data.price,
            finalPrice,
            idImage: data.idFile,
          },
        );
      } catch (error) {
        console.error("Life document email failed:", error);
      }
    }

    return document;
  }

  async createIndividualHealthDocument(
    data: createHealthDocumentDto,
    userId: number,
  ) {
    const rule = await this.prisma.healthRules.findUnique({
      where: {
        id: data.ruleId,
      },
    });

    if (!rule) {
      throw new NotFoundException("rule not found");
    }
    let finalPrice = rule.price;

    if (data.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: { id: data.offerId },
      });

      if (!offer) throw new NotFoundException("Offer not found");

      const discountAmount = (finalPrice * offer.discount) / 100;

      finalPrice = finalPrice - discountAmount;
    }

    const document = await this.prisma.insuranceDocument.create({
      data: {
        insuranceType: "HEALTH",
        userId: userId,
        planId: rule.planId,
        companyId: rule.insuranceCompanyId,
      },
      include: {
        company: true,
      },
    });

    await this.prisma.insuranceDocumentHealthInfo.create({
      data: {
        totalPrice: finalPrice,
        insuranceDocumentId: document.id,
        type: "INDIVIDUAL",
        members: {
          create: {
            age: data.age,
            idImage: data.idFile,
            image: data.avatar,
            gender: data.gender,
            price: finalPrice,
            ruleId: data.ruleId,
          },
        },
      },
    });
    if (document.company?.email) {
      try {
        await this.emailService.sendIndividualHealthDocumentEmail(
          document.company.email,
          {
            documentId: document.id,
            age: data.age,
            gender: data.gender,
            price: finalPrice,
            idImage: data.idFile,
            avatar: data.avatar,
          },
        );
      } catch (error) {
        console.error("Individual health email failed", error);
      }
    }
    return document;
  }

  async createManyHealthDocument(data: any, userId: number) {
    return this.prisma.$transaction(async (tx) => {
      // 1️⃣ Validate plan
      const plan = await tx.insurancePlan.findUnique({
        where: { id: data.planId },
      });

      if (!plan) {
        throw new NotFoundException("Plan not found");
      }

      if (!data.members.length) {
        throw new BadRequestException("Members required");
      }

      // 2️⃣ Build members with automatic rule selection
      let totalPrice = 0;

      const membersCreate = [];

      for (const member of data.members) {
        const rule = await tx.healthRules.findFirst({
          where: {
            planId: data.planId,
            insuranceCompanyId: data.companyId,
            gender: member.gender,
            from: { lte: member.age },
            to: { gte: member.age },
          },
        });

        if (!rule) {
          throw new BadRequestException(
            `No rule found for age ${member.age} and gender ${member.gender}`,
          );
        }

        totalPrice += rule.price;

        membersCreate.push({
          age: member.age,
          gender: member.gender,
          price: rule.price,
          image: member.avatar ?? "",
          idImage: member.idFile ?? "",
          ruleId: rule.id,
        });
      }

      if (data.offerId) {
        const offer = await this.prisma.offers.findUnique({
          where: { id: data.offerId },
        });

        if (!offer) throw new NotFoundException("Offer not found");

        const discountAmount = (totalPrice * offer.discount) / 100;

        totalPrice = totalPrice - discountAmount;
      }
      // 3️⃣ Create document with nested relations
      const document = await tx.insuranceDocument.create({
        data: {
          insuranceType: "HEALTH",
          userId,
          planId: data.planId,
          companyId: data.companyId,
          offerId: data.offerId,
          healthInfo: {
            create: {
              type: data.type,
              totalPrice,
              groupName: data.groupName,
              companyTaxRegister: data.companyTaxRegister,
              companyCommercialRegister: data.companyCommercialRegister,
              members: {
                create: membersCreate,
              },
            },
          },
        },
        include: {
          company: true,
          healthInfo: {
            include: {
              members: true,
            },
          },
        },
      });

      if (document.companyId) {
        if (document.company?.email) {
          try {
            await this.emailService.sendGroupHealthDocumentEmail(
              document.company.email,
              {
                documentId: document.id,
                totalPrice,
                groupName: data.groupName,
                members: membersCreate,
              },
            );
          } catch (error) {
            console.error("Group health email failed", error);
          }
        }
      }
      return document;
    });
  }

  async getAll(
    query: {
      page?: number;
      size?: number;
      companyId?: number;
      planId?: number;
      userId?: number;
      partnerId?: number;
      confirmed?: boolean;
      insuranceType?: InsuranceTypeEnum;
      search?: string;
      status?: DocumentStatus;
    },
    loggedInUser: LoggedInUserType,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const size = Math.min(100, Math.max(1, Number(query.size) || 10));
    const now = new Date();
    const search = query.search?.trim().slice(0, 100);

    const base: Prisma.InsuranceDocumentWhereInput = {
      companyId: query.companyId,
      planId: query.planId,
      confirmed: query.confirmed,
      insuranceType: query.insuranceType,
      userId: loggedInUser.role === "CLIENT" ? loggedInUser.id : undefined,
      partnerId:
        loggedInUser.role === "PARTNER"
          ? loggedInUser.id
          : query.partnerId
            ? query.partnerId
            : undefined,
      salesId: loggedInUser.role === "SALES" ? loggedInUser.id : undefined,
      ...(search
        ? {
            OR: [
              { user: { name: { contains: search, mode: "insensitive" } } },
              { user: { phone: { contains: search } } },
              { documentNumber: { contains: search, mode: "insensitive" } },
              ...(/^\d{1,9}$/.test(search) ? [{ id: Number(search) }] : []),
            ],
          }
        : {}),
    };
    const where: Prisma.InsuranceDocumentWhereInput = query.status
      ? { AND: [base, documentStatusWhere(query.status, now)] }
      : base;

    const [data, total, ...counts] = await this.prisma.$transaction([
      this.prisma.insuranceDocument.findMany({
        where,
        skip: (page - 1) * size,
        take: size,
        orderBy: { createdAt: "desc" },
        select: documentSelect,
      }),
      this.prisma.insuranceDocument.count({ where }),
      // Per-status counts for the current filters (ignoring the status filter itself).
      ...DOCUMENT_STATUSES.map((status) =>
        this.prisma.insuranceDocument.count({
          where: { AND: [base, documentStatusWhere(status, now)] },
        }),
      ),
    ]);

    return {
      data,
      total,
      page,
      size,
      totalPages: Math.ceil(total / size),
      counts: Object.fromEntries(
        DOCUMENT_STATUSES.map((status, i) => [status, counts[i]]),
      ) as Record<DocumentStatus, number>,
    };
  }

  async getOne(id: number, actor: LoggedInUserType) {
    await this.payments.assertDocumentAccess(id, actor);
    const document = await this.prisma.insuranceDocument.findUnique({
      where: { id },
      select: documentSelect,
    });

    if (!document) {
      throw new NotFoundException("Document not found");
    }

    return document;
  }

  async getOneByDocumentNumber(
    documentNumber: string,
    actor: LoggedInUserType,
  ) {
    const document = await this.prisma.insuranceDocument.findFirst({
      where: { documentNumber },
      select: documentSelect,
    });

    if (!document) {
      throw new NotFoundException("Document not found");
    }

    await this.payments.assertDocumentAccess(document.id, actor);
    return document;
  }

  async updateDocument(
    id: number,
    data:
      | createCarDocumentDto
      | createLifeDocumentDto
      | createHealthDocumentDto
      | CreateGroupHealthDocDto,
    actor: LoggedInUserType,
  ) {
    const document = await this.prisma.insuranceDocument.findUnique({
      where: { id },
      include: {
        carInfo: true,
        lifeInfo: true,
        healthInfo: {
          include: { members: true },
        },
      },
    });

    if (!document) {
      throw new NotFoundException("Document not found");
    }

    switch (document.insuranceType) {
      case "CAR":
        return this.updateCarDocument(id, data as createCarDocumentDto, actor);

      case "LIFE":
        return this.updateLifeDocument(
          id,
          data as createLifeDocumentDto,
          actor,
        );

      case "HEALTH":
        if (document.healthInfo?.type === "INDIVIDUAL") {
          return this.updateIndividualHealthDocument(
            id,
            data as createHealthDocumentDto,
            actor,
          );
        } else {
          return this.updateGroupHealthDocument(
            id,
            data as CreateGroupHealthDocDto,
            actor,
          );
        }

      default:
        throw new BadRequestException("Unsupported type");
    }
  }

  async updateCarDocument(
    id: number,
    data: createCarDocumentDto,
    actor: LoggedInUserType,
  ) {
    return this.payments.editUnapprovedDocument(id, actor, async (tx) => {
      // const rule = await tx.carRules.findUnique({
      //   where: { id: data.ruleId },
      // });

      // if (!rule) throw new NotFoundException("Rule not found");

      await tx.insuranceDocument.update({
        where: { id },
        data: {
          paidKey: data.paidKey,
          paidImage: data.paidImage,
        },
      });

      return tx.insuranceDocumentCarInfo.update({
        where: { insuranceDocumentId: id },
        data: {
          // price: data.price,
          // finalPrice: (data.price * rule.persitage) / 100,
          // ruleId: data.ruleId,
          // carYearId: data.carYearId,

          ...(data.idFile && { idImage: data.idFile }),
          ...(data.carLicenseFile && { carLicence: data.carLicenseFile }),
          ...(data.driveLicenseFile && { driveLicence: data.driveLicenseFile }),
        },
      });
    });
  }

  async updateLifeDocument(
    id: number,
    data: createLifeDocumentDto,
    actor: LoggedInUserType,
  ) {
    return this.payments.editUnapprovedDocument(id, actor, async (tx) => {
      // const rule = await tx.lifeRules.findUnique({
      //   where: { id: data.ruleId },
      // });

      // if (!rule) throw new NotFoundException("Rule not found");

      await tx.insuranceDocument.update({
        where: { id },
        data: {
          paidKey: data.paidKey,
          paidImage: data.paidImage,
        },
      });

      return tx.insuranceDocumentLifeInfo.update({
        where: { insuranceDocumentId: id },
        data: {
          // price: data.price,
          // finalPrice: (data.price * rule.persitage) / 100,
          // ruleId: data.ruleId,

          ...(data.idFile && { idImage: data.idFile }),
        },
      });
    });
  }

  async updateIndividualHealthDocument(
    id: number,
    data: createHealthDocumentDto,
    actor: LoggedInUserType,
  ) {
    return this.payments.editUnapprovedDocument(id, actor, async (tx) => {
      // const rule = await tx.healthRules.findUnique({
      //   where: { id: data.ruleId },
      // });

      // if (!rule) throw new NotFoundException("Rule not found");

      await tx.insuranceDocument.update({
        where: { id },
        data: {
          paidKey: data.paidKey,
          paidImage: data.paidImage,
        },
      });

      const healthInfo = await tx.insuranceDocumentHealthInfo.findUnique({
        where: { insuranceDocumentId: id },
        include: { members: true },
      });

      const memberId = healthInfo.members[0].id;

      await tx.member.update({
        where: { id: memberId },
        data: {
          age: data.age,
          gender: data.gender,
          // price: rule.price,
          // ruleId: rule.id,

          ...(data.avatar && { image: data.avatar }),
          ...(data.idFile && { idImage: data.idFile }),
        },
      });

      return tx.insuranceDocumentHealthInfo.update({
        where: { insuranceDocumentId: id },
        data: {
          // totalPrice: rule.price,
        },
      });
    });
  }

  async updateGroupHealthDocument(
    id: number,
    data: CreateGroupHealthDocDto,
    actor: LoggedInUserType,
  ) {
    return this.payments.editUnapprovedDocument(id, actor, async (tx) => {
      const healthInfo = await tx.insuranceDocumentHealthInfo.findUnique({
        where: { insuranceDocumentId: id },
      });

      if (!healthInfo) {
        throw new NotFoundException("Health info not found");
      }

      await tx.insuranceDocument.update({
        where: { id },
        data: {
          paidKey: data.paidKey,
          paidImage: data.paidImage,
        },
      });

      // delete old members
      // await tx.member.deleteMany({
      //   where: {
      //     insuranceDocumentHealthInfoId: healthInfo.id,
      //   },
      // });

      // recreate members
      // let totalPrice = 0;
      // const membersCreate = [];

      // for (const member of data.members) {
      //   const rule = await tx.healthRules.findFirst({
      //     where: {
      //       planId: data.planId,
      //       insuranceCompanyId: data.companyId,
      //       gender: member.gender,
      //       from: { lte: member.age },
      //       to: { gte: member.age },
      //     },
      //   });

      //   totalPrice += rule.price;

      //   membersCreate.push({
      //     age: member.age,
      //     gender: member.gender,
      //     price: rule.price,
      //     image: member.avatar,
      //     idImage: member.idFile,
      //     ruleId: rule.id,
      //   });
      // }

      return tx.insuranceDocumentHealthInfo.update({
        where: { insuranceDocumentId: id },
        data: {
          // totalPrice,
          // groupName: data.groupName,
          // companyTaxRegister: data.companyTaxRegister,
          // companyCommercialRegister: data.companyCommercialRegister,
          // members: {
          //   create: membersCreate,
          // },
        },
        include: {
          members: true,
        },
      });
    });
  }

  async createRenew(dto: CreateRenewDto, actor: LoggedInUserType) {
    await this.payments.assertDocumentAccess(dto.documentId, actor);
    const document = await this.prisma.insuranceDocument.findUnique({
      where: { id: dto.documentId },
    });

    if (!document) {
      throw new NotFoundException("Document not found");
    }

    return this.prisma.insuranceDocumentRenew.create({
      data: {
        insuranceDocumentId: dto.documentId,
        paidKey: dto.paidKey,
      },
    });
  }

  async confirmDocument(
    id: number,
    dto: updateDocument,
    actor: LoggedInUserType,
  ) {
    const { document, changed } = await this.payments.approveDocument(
      id,
      dto,
      actor,
    );
    if (!changed) return document;

    const paymentPage = this.payments.paymentPage(id);

    await this.notificationsService.sendNotification({
      title: "تأكيد الوثيقة",
      content: `تمت الموافقة على الوثيقة ${document.documentNumber}. يرجى إتمام الدفع من التطبيق.`,
      userId: document.userId,
    });

    await confirmDoc(document.user.phone, {
      documentNumber: document.documentNumber || "",
      startDate: document.startDate.toDateString(),
      endDate: document.endDate.toDateString(),
      value: (document.approvedAmountCents / 100).toFixed(2),
      payment: paymentPage
        ? `يرجى إتمام الدفع عبر الرابط التالي: ${paymentPage}`
        : "يرجى فتح الوثيقة في التطبيق والضغط على دفع.",
    });
    return document;
  }

  async confirmDocumentRenew(
    id: number,
    dto: ConfirmRenewalDto,
    actor: LoggedInUserType,
  ) {
    const result = await this.payments.approveRenewal(id, dto, actor);
    if (result.changed) {
      await this.notificationsService.sendNotification({
        title: "الموافقة على طلب التجديد",
        content: `تمت الموافقة على تجديد الوثيقة ${result.document.documentNumber}. يرجى إتمام الدفع لتفعيل التجديد.`,
        userId: result.document.userId,
      });
    }
    return result.renewal;
  }

  async updateRenew(id: number, dto: UpdateRenewDto, actor: LoggedInUserType) {
    const target = await this.payments.targetForRenewal(id);
    await this.payments.assertDocumentAccess(target.documentId, actor);
    // Evidence only; neither approval nor payment status can be changed here.
    return this.prisma.insuranceDocumentRenew.update({
      where: { id },
      data: { paidKey: dto.paidKey, paidImage: dto.paidImage },
    });
  }

  async createRefund(dto: CreateRefundDto, actor: LoggedInUserType) {
    console.log(dto);
    await this.payments.assertDocumentAccess(dto.documentId, actor);

    console.log(dto);

    const document = await this.prisma.insuranceDocument.findUnique({
      where: { id: dto.documentId },
      include: {
        company: true,
        user: true,
      },
    });

    if (!document) {
      throw new NotFoundException("Document not found");
    }

    if (document.company?.refundEmail) {
      await this.emailService.sendCompanyRefundDocumentEmail(
        document.company?.refundEmail,
        {
          documentId: document.documentNumber,
          carNumber: dto.carNumber,
          description: dto.description,
          clientName: document.user.name,
          clientPhone: document.user.phone,
          companyName: document.company.name,
          idImage: dto.idImage,
          carLicence: dto.carLicence,
          driveLicence: dto.driveLicence,
        },
      );
    }

    return this.prisma.refund.create({
      data: {
        insuranceDocumentId: dto.documentId,
        carNumber: dto.carNumber,
        description: dto.description,
        idImage: dto.idImage,
        carLicence: dto.carLicence,
        driveLicence: dto.driveLicence,
      },
    });
  }

  private async isActiveAdmin(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, active: true, deleted: true },
    });
    return !!user && user.role === "ADMIN" && user.active && !user.deleted;
  }

  async updateRefund(
    id: number,
    dto: UpdateRefundDto,
    actor: LoggedInUserType,
  ) {
    const refund = await this.prisma.refund.findUnique({
      where: { id },
      select: {
        status: true,
        insuranceDocument: {
          select: {
            id: true,
            documentNumber: true,
            user: { select: { id: true, phone: true } },
          },
        },
      },
    });
    if (!refund) throw new NotFoundException("طلب التعويض غير موجود");

    const admin = await this.isActiveAdmin(actor.id);
    // Claims without a document can only be managed by admins.
    if (!refund.insuranceDocument && !admin)
      throw new NotFoundException("طلب التعويض غير موجود");
    if (!admin && refund.insuranceDocument) {
      // Owners (and their partner/sales) may only replace their own files or description.
      await this.payments.assertDocumentAccess(
        refund.insuranceDocument.id,
        actor,
      );
      if (dto.status !== undefined || dto.adminNote !== undefined)
        throw new ForbiddenException("Only admins can change a claim status");
    }

    const note = dto.adminNote?.trim();
    const updated = await this.prisma.refund.update({
      where: { id },
      data: {
        ...(admin && dto.status ? { status: dto.status } : {}),
        ...(admin && dto.adminNote !== undefined
          ? { adminNote: note || null }
          : {}),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.idImage && { idImage: dto.idImage }),
        ...(dto.carLicence && { carLicence: dto.carLicence }),
        ...(dto.driveLicence && { driveLicence: dto.driveLicence }),
      },
    });

    // Tell the customer after the change is saved; a delivery failure must not undo it.
    if (admin && refund.insuranceDocument && (dto.status || note)) {
      const statusAr: Record<string, string> = {
        processing: "تحت المعالجة",
        confirmed: "تمت الموافقة على التعويض",
        canceled: "تم الرفض",
      };
      const status = statusAr[updated.status] ?? updated.status;
      const number = refund.insuranceDocument.documentNumber || "";
      try {
        await this.notificationsService.sendNotification({
          title: "تحديث طلب التعويض",
          content: `حالة طلب التعويض${number ? ` للوثيقة ${number}` : ""}: ${status}${note ? `\n${note}` : ""}`,
          userId: refund.insuranceDocument.user.id,
        });
        await confirmRefund(refund.insuranceDocument.user.phone, {
          documentNumber: number,
          status,
          notes: note || "لا يوجد",
        });
      } catch {
        this.logger.warn(`Refund ${id}: customer notification failed`);
      }
    }
    return updated;
  }

  async getAllRenewRequests(
    query: {
      page?: number;
      size?: number;
      userId?: number;
      documentId?: number;
      confirmed?: boolean;
      paid?: boolean;
      search?: string;
      status?: RenewalStatus;
    },
    actor: LoggedInUserType,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const size = Math.min(100, Math.max(1, Number(query.size) || 10));
    const search = query.search?.trim().slice(0, 100);

    const base: Prisma.InsuranceDocumentRenewWhereInput = {
      insuranceDocumentId: query.documentId,
      confirmed: query.confirmed,
      paid: query.paid,
      insuranceDocument: documentScope(actor, query.userId),
      ...(search
        ? {
            OR: [
              { insuranceDocument: documentSearch(search) },
              ...(/^\d{1,9}$/.test(search) ? [{ id: Number(search) }] : []),
            ],
          }
        : {}),
    };
    const where: Prisma.InsuranceDocumentRenewWhereInput = query.status
      ? { AND: [base, renewalStatusWhere(query.status)] }
      : base;

    const [data, total, ...counts] = await this.prisma.$transaction([
      this.prisma.insuranceDocumentRenew.findMany({
        where,
        skip: (page - 1) * size,
        take: size,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          confirmed: true,
          paid: true,
          approvedAmountCents: true,
          currency: true,
          paidAt: true,
          approvedStartDate: true,
          approvedEndDate: true,
          paidKey: true,
          paidImage: true,
          createdAt: true,
          policyFileName: true,
          policyFileAt: true,
          payments: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { provider: true, status: true, rejectionReason: true },
          },
          insuranceDocument: {
            select: documentSelect,
          },
        },
      }),

      this.prisma.insuranceDocumentRenew.count({ where }),
      ...RENEWAL_STATUSES.map((status) =>
        this.prisma.insuranceDocumentRenew.count({
          where: { AND: [base, renewalStatusWhere(status)] },
        }),
      ),
    ]);

    return {
      data,
      total,
      page,
      size,
      totalPages: Math.ceil(total / size),
      counts: Object.fromEntries(
        RENEWAL_STATUSES.map((status, i) => [status, counts[i]]),
      ) as Record<RenewalStatus, number>,
    };
  }

  async getAllRefundRequests(
    query: {
      page?: number;
      size?: number;
      userId?: number;
      documentId?: number;
      status?: RefundStatus;
      search?: string;
    },
    actor: LoggedInUserType,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const size = Math.min(100, Math.max(1, Number(query.size) || 10));
    const search = query.search?.trim().slice(0, 100);

    const base: Prisma.RefundWhereInput = {
      insuranceDocumentId: query.documentId,
      insuranceDocument: documentScope(actor, query.userId),
      ...(search
        ? {
            OR: [
              { insuranceDocument: documentSearch(search) },
              { carNumber: { contains: search, mode: "insensitive" } },
              ...(/^\d{1,9}$/.test(search) ? [{ id: Number(search) }] : []),
            ],
          }
        : {}),
    };
    const where: Prisma.RefundWhereInput = query.status
      ? { AND: [base, { status: query.status }] }
      : base;

    const [data, total, ...counts] = await this.prisma.$transaction([
      this.prisma.refund.findMany({
        where,
        skip: (page - 1) * size,
        take: size,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          carNumber: true,
          createdAt: true,
          idImage: true,
          carLicence: true,
          driveLicence: true,
          description: true,
          adminNote: true,
          updatedAt: true,
          insuranceDocument: {
            select: documentSelect,
          },
        },
      }),

      this.prisma.refund.count({ where }),
      ...REFUND_STATUSES.map((status) =>
        this.prisma.refund.count({ where: { AND: [base, { status }] } }),
      ),
    ]);

    return {
      data,
      total,
      page,
      size,
      totalPages: Math.ceil(total / size),
      counts: Object.fromEntries(
        REFUND_STATUSES.map((status, i) => [status, counts[i]]),
      ) as Record<RefundStatus, number>,
    };
  }

  async updateDocumentInfo(
    id: number,
    dto: UpdateDocumentDto,
    actor: LoggedInUserType,
    files?: Record<string, Express.Multer.File[] | undefined>,
  ) {
    const existing = await this.prisma.insuranceDocument.findUnique({
      where: { id },
      select: { id: true, insuranceType: true },
    });
    if (!existing) throw new NotFoundException("الوثيقة غير موجودة");

    // merge uploaded files into the matching info block
    if (files) {
      const idImage = this.filePath(files.idImage?.[0]);
      const carLicence = this.filePath(files.carLicence?.[0]);
      const driveLicence = this.filePath(files.driveLicence?.[0]);

      if (existing.insuranceType === "CAR") {
        dto.carInfo = {
          ...dto.carInfo,
          ...(idImage && { idImage }),
          ...(carLicence && { carLicence }),
          ...(driveLicence && { driveLicence }),
        };
      }

      if (existing.insuranceType === "LIFE" && idImage) {
        dto.lifeInfo = { ...dto.lifeInfo, idImage };
      }

      const companyCommercialRegister = this.filePath(
        files.companyCommercialRegister?.[0],
      );
      const companyTaxRegister = this.filePath(files.companyTaxRegister?.[0]);
      if (
        existing.insuranceType === "HEALTH" &&
        (companyCommercialRegister || companyTaxRegister)
      ) {
        dto.healthInfo = {
          ...dto.healthInfo,
          ...(companyCommercialRegister && { companyCommercialRegister }),
          ...(companyTaxRegister && { companyTaxRegister }),
        };
      }
    }

    // 2. Build the base document update (only fields that were sent)
    const data: Prisma.InsuranceDocumentUpdateInput = {};

    if (dto.startDate !== undefined) data.startDate = new Date(dto.startDate);
    if (dto.endDate !== undefined) data.endDate = new Date(dto.endDate);
    if (dto.paidKey !== undefined) data.paidKey = dto.paidKey;
    if (dto.documentNumber !== undefined)
      data.documentNumber = dto.documentNumber;

    // 3. Nested update for the matching type only
    if (dto.carInfo && existing.insuranceType === "CAR") {
      data.carInfo = { update: dto.carInfo };
    }

    if (dto.lifeInfo && existing.insuranceType === "LIFE") {
      data.lifeInfo = { update: dto.lifeInfo };
    }

    if (dto.healthInfo && existing.insuranceType === "HEALTH") {
      const { members, ...healthFields } = dto.healthInfo;
      data.healthInfo = { update: healthFields };
    }

    if (existing.insuranceType === "HEALTH" && dto.healthInfo?.members) {
      dto.healthInfo.members = dto.healthInfo.members.map((member, i) => {
        const image = this.filePath(files?.[`memberImage_${i}`]?.[0]);
        const idImage = this.filePath(files?.[`memberIdImage_${i}`]?.[0]);
        return {
          ...member,
          ...(image && { image }),
          ...(idImage && { idImage }),
        };
      });
    }

    // 4. Run document (+ its info) update and member updates in one transaction
    return this.payments.editUnapprovedDocument(id, actor, async (tx) => {
      const document = await tx.insuranceDocument.update({
        where: { id },
        data,
        include: {
          carInfo: true,
          lifeInfo: true,
          healthInfo: { include: { members: true } },
        },
      });

      // Members are updated one-by-one since each has its own id
      if (
        existing.insuranceType === "HEALTH" &&
        dto.healthInfo?.members?.length
      ) {
        // guard: only allow updating members that belong to this document
        const ownMemberIds = new Set(
          document.healthInfo?.members.map((m) => m.id) ?? [],
        );

        for (const member of dto.healthInfo.members) {
          if (!ownMemberIds.has(member.id)) {
            throw new BadRequestException(
              `العضو رقم ${member.id} لا ينتمي لهذه الوثيقة`,
            );
          }

          const { id: memberId, ...memberFields } = member;
          await tx.member.update({
            where: { id: memberId },
            data: memberFields,
          });
        }

        // re-fetch so the response reflects updated members
        return tx.insuranceDocument.findUnique({
          where: { id },
          include: {
            carInfo: true,
            lifeInfo: true,
            healthInfo: { include: { members: true } },
          },
        });
      }

      return document;
    });
  }

  async deleteDocument(id: number, actor: LoggedInUserType) {
    const existing = await this.prisma.insuranceDocument.findUnique({
      where: { id },
      select: {
        id: true,
        confirmed: true,
        carInfo: {
          select: { idImage: true, carLicence: true, driveLicence: true },
        },
        lifeInfo: { select: { idImage: true } },
        healthInfo: {
          select: {
            companyTaxRegister: true,
            companyCommercialRegister: true,
            members: { select: { image: true, idImage: true } },
          },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException("الوثيقة غير موجودة");
    }

    // block deletion of confirmed documents
    if (existing.confirmed) {
      throw new BadRequestException("لا يمكن حذف وثيقة تم تأكيدها");
    }

    // delete the row — cascade removes carInfo/lifeInfo/healthInfo/members
    await this.payments.editUnapprovedDocument(id, actor, (tx) =>
      tx.insuranceDocument.delete({ where: { id } }),
    );

    // clean up uploaded files from disk (optional but recommended)
    const paths: (string | null | undefined)[] = [
      existing.carInfo?.idImage,
      existing.carInfo?.carLicence,
      existing.carInfo?.driveLicence,
      existing.lifeInfo?.idImage,
      existing.healthInfo?.companyTaxRegister,
      existing.healthInfo?.companyCommercialRegister,
      ...(existing.healthInfo?.members.flatMap((m) => [m.image, m.idImage]) ??
        []),
    ];

    await this.removeFiles(paths);

    return { message: "تم حذف الوثيقة بنجاح" };
  }

  // safely unlink a batch of stored files, ignoring missing ones
  private async removeFiles(paths: (string | null | undefined)[]) {
    await Promise.all(
      paths
        .filter((p): p is string => !!p)
        .map(async (p) => {
          // stored as "/uploads/documents/xxx" -> resolve to disk path
          const filePath = join(process.cwd(), p.replace(/^\//, ""));
          try {
            await fs.unlink(filePath);
          } catch {
            // file already gone or never existed — ignore
          }
        }),
    );
  }
}
