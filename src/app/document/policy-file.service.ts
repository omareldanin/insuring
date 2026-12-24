import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { join, basename } from "path";
import { stat } from "fs/promises";
import { UserRole } from "@prisma/client";
import { env } from "src/config";
import { PrismaService } from "src/prisma/prisma.service";
import { assertActiveAdmin } from "src/middlewares/assert-admin";
import { NotificationService } from "../notification/notification.service";
import { PaymentsService } from "../payments/payments.service";
import { LoggedInUserType } from "../auth/auth.dto";
import {
  assertPdf,
  displayName,
  POLICY_DIR,
  removePolicyFile,
  signPolicyLink,
  verifyPolicyLink,
  type PolicyKind,
} from "./policy-files";

const ADMIN_ONLY = "Only admins can manage policy files";

type Target = {
  confirmed: boolean;
  documentId: number;
  documentNumber: string | null;
  userId: number;
  paid: boolean;
  policyFile: string | null;
  policyFileName: string | null;
};

@Injectable()
export class PolicyFileService {
  constructor(
    private prisma: PrismaService,
    private payments: PaymentsService,
    private notifications: NotificationService,
  ) {}

  private async target(kind: PolicyKind, id: number): Promise<Target> {
    if (kind === "document") {
      const doc = await this.prisma.insuranceDocument.findUnique({
        where: { id },
        select: {
          id: true,
          confirmed: true,
          documentNumber: true,
          userId: true,
          paid: true,
          policyFile: true,
          policyFileName: true,
        },
      });
      if (!doc) throw new NotFoundException("Document not found");
      return { ...doc, documentId: doc.id };
    }
    const renewal = await this.prisma.insuranceDocumentRenew.findUnique({
      where: { id },
      select: {
        confirmed: true,
        paid: true,
        policyFile: true,
        policyFileName: true,
        insuranceDocument: { select: { id: true, documentNumber: true, userId: true } },
      },
    });
    if (!renewal?.insuranceDocument) throw new NotFoundException("Renewal not found");
    const doc = renewal.insuranceDocument;
    return {
      confirmed: renewal.confirmed,
      documentId: doc.id,
      documentNumber: doc.documentNumber,
      userId: doc.userId,
      paid: renewal.paid,
      policyFile: renewal.policyFile,
      policyFileName: renewal.policyFileName,
    };
  }

  private save(kind: PolicyKind, id: number, data: {
    policyFile: string | null;
    policyFileName: string | null;
    policyFileAt: Date | null;
  }) {
    return kind === "document"
      ? this.prisma.insuranceDocument.update({ where: { id }, data, select: { id: true } })
      : this.prisma.insuranceDocumentRenew.update({ where: { id }, data, select: { id: true } });
  }

  /**
   * Stores (or replaces) the policy PDF. The uploaded file is removed again if
   * anything fails, so rejected uploads never stay on disk.
   */
  async attach(
    kind: PolicyKind,
    id: number,
    file: Express.Multer.File,
    actor: LoggedInUserType,
    options: { notify: boolean },
  ) {
    try {
      await assertActiveAdmin(this.prisma, actor, ADMIN_ONLY);
      await assertPdf(file);
      const target = await this.target(kind, id);
      // The policy is issued after approval; an unapproved request has nothing to attach.
      if (!target.confirmed)
        throw new ConflictException({
          message: "Approve it first; the policy file comes with the approval",
          code: "POLICY_FILE_NOT_APPROVED",
        });
      const name = displayName(file.originalname);
      const at = new Date();
      await this.save(kind, id, {
        policyFile: file.filename,
        policyFileName: name,
        policyFileAt: at,
      });
      await removePolicyFile(target.policyFile);

      // Before payment the file stays hidden; the customer is told when it can be opened.
      if (options.notify && target.paid)
        await this.notifications
          .sendNotification({
            title: kind === "document" ? "ملف الوثيقة جاهز" : "ملف التجديد جاهز",
            content: `يمكنك الآن تحميل ملف ${kind === "document" ? "الوثيقة" : "تجديد الوثيقة"} ${target.documentNumber ?? ""} من التطبيق.`,
            userId: target.userId,
          })
          .catch(() => undefined);

      return { policyFileName: name, policyFileAt: at };
    } catch (error) {
      await removePolicyFile(file.filename);
      throw error;
    }
  }

  async remove(kind: PolicyKind, id: number, actor: LoggedInUserType) {
    await assertActiveAdmin(this.prisma, actor, ADMIN_ONLY);
    const target = await this.target(kind, id);
    await this.save(kind, id, { policyFile: null, policyFileName: null, policyFileAt: null });
    await removePolicyFile(target.policyFile);
    return { message: "success" };
  }

  /**
   * A 10-minute link anyone holding it can open (the app opens it in the browser).
   * Admins always; the customer, its partner and sales person once it is paid.
   */
  async link(kind: PolicyKind, id: number, actor: LoggedInUserType) {
    const target = await this.target(kind, id);
    await this.payments.assertDocumentAccess(target.documentId, actor);
    if (!target.policyFile)
      throw new NotFoundException({ message: "No policy file was uploaded", code: "POLICY_FILE_MISSING" });

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { role: true },
    });
    if (user?.role !== UserRole.ADMIN && !target.paid)
      throw new ForbiddenException({
        message: "The policy file is available after payment",
        code: "POLICY_FILE_UNPAID",
      });

    const { token, expiresAt } = signPolicyLink(env.ACCESS_TOKEN_SECRET, kind, id);
    // A path, not a full URL: behind the proxy the server does not know its public https address.
    return {
      path: `document/files/policy/${token}`,
      expiresAt,
      name: target.policyFileName ?? "policy.pdf",
    };
  }

  /** Resolves a signed link to the file on disk. */
  async open(token: string) {
    const link = verifyPolicyLink(env.ACCESS_TOKEN_SECRET, token);
    if (!link)
      throw new ForbiddenException({ message: "This link expired; open the file again", code: "POLICY_LINK_EXPIRED" });
    const target = await this.target(link.kind, link.id);
    if (!target.policyFile) throw new NotFoundException("No policy file was uploaded");
    const path = join(POLICY_DIR, basename(target.policyFile));
    await stat(path).catch(() => {
      throw new NotFoundException("The policy file is missing on the server");
    });
    return { path, name: target.policyFileName ?? "policy.pdf" };
  }
}
