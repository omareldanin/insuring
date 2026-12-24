import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Request } from "express";
import { diskStorage } from "multer";
import { extname } from "path";
import { JwtAuthGuard } from "../../middlewares/jwt-auth.guard";
import { PaymentActor, PaymentsService } from "./payments.service";
import {
  AdminPaymentsQuery,
  CheckoutDto,
  RejectProofDto,
  RequestToPayDto,
  SubmitProofDto,
} from "./admin-payments.dto";

type AuthenticatedRequest = Request & { user: PaymentActor };

/** Transfer screenshots: images only, up to 5 MB, stored under uploads/payments. */
const ProofImage = () =>
  UseInterceptors(
    FileInterceptor("image", {
      storage: diskStorage({
        destination: "./uploads/payments",
        filename: (_req, file, cb) =>
          cb(
            null,
            `${Date.now()}-${Math.round(Math.random() * 1e9)}${extname(file.originalname).toLowerCase()}`,
          ),
      }),
      limits: { fileSize: 5 * 1024 * 1024, files: 1 },
      fileFilter: (_req, file, cb) =>
        // Some mobile clients send application/octet-stream: accept a known image extension too.
        /^image\/(jpeg|png|webp|heic|heif)$/.test(file.mimetype) ||
        /\.(jpe?g|png|webp|heic|heif)$/i.test(file.originalname)
          ? cb(null, true)
          : cb(
              new BadRequestException("The screenshot must be an image"),
              false,
            ),
    }),
  );
const proofPath = (file?: Express.Multer.File) =>
  file ? `uploads/payments/${file.filename}` : null;

@Controller("payments")
@UseGuards(JwtAuthGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get("admin")
  adminList(
    @Query() query: AdminPaymentsQuery,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.adminList(query, req.user);
  }

  @Get("admin/:id")
  adminDetail(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.adminDetail(id, req.user);
  }

  @Post("admin/:id/sync")
  @HttpCode(200)
  adminSync(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.adminSync(id, req.user);
  }

  /** Bank transfer / payment link: the money arrived, activate the policy or renewal. */
  @Post("admin/:id/approve")
  @HttpCode(200)
  adminApprove(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.adminApprove(id, req.user);
  }

  @Post("admin/:id/reject")
  @HttpCode(200)
  adminReject(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: RejectProofDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.adminReject(id, body.reason, req.user);
  }

  /** Enabled payment methods for the client to offer. */
  @Get("methods")
  methods() {
    return this.payments.methods();
  }

  @Get("review")
  review(@Req() req: AuthenticatedRequest) {
    return this.payments.listReview(req.user);
  }

  @Post("documents/:id/checkout")
  checkout(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: CheckoutDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.checkout({ documentId: id }, req.user, body?.provider);
  }

  /** Bank transfer / payment link proof for an approved document. */
  @Post("documents/:id/proof")
  @ProofImage()
  submitDocumentProof(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: SubmitProofDto,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.submitProof({ documentId: id }, req.user, {
      method: body.method,
      reference: body.reference,
      image: proofPath(file),
    });
  }

  @Post("renewals/:id/proof")
  @ProofImage()
  async submitRenewalProof(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: SubmitProofDto,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.submitProof(
      await this.payments.targetForRenewal(id),
      req.user,
      { method: body.method, reference: body.reference, image: proofPath(file) },
    );
  }

  @Get("documents/:id/status")
  status(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.status({ documentId: id }, req.user);
  }

  @Post("renewals/:id/checkout")
  async renewalCheckout(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: CheckoutDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.checkout(
      await this.payments.targetForRenewal(id),
      req.user,
      body?.provider,
    );
  }

  @Get("renewals/:id/status")
  async renewalStatus(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.status(
      await this.payments.targetForRenewal(id),
      req.user,
    );
  }

  @Post(":id/cancel")
  @HttpCode(200)
  cancel(
    @Param("id", ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.cancel(id, req.user);
  }

  @Post(":id/request-to-pay")
  @HttpCode(200)
  requestToPay(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: RequestToPayDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.payments.requestToPay(id, body ?? {}, req.user);
  }
}

// Intentionally separate: UPG has no user JWT. SecureHash authentication is mandatory.
// There is deliberately no refund route: refunds are disabled.
@Controller("payments/upg")
export class UpgNotificationController {
  constructor(private readonly payments: PaymentsService) {}

  @Post("notification")
  @HttpCode(200)
  notification(@Req() req: Request) {
    // Read the parsed JSON directly: global DTO whitelisting must not strip signed fields.
    return this.payments.upgNotification(req.body);
  }
}

// Intentionally separate: Flash has no user JWT. HMAC authentication is mandatory.
@Controller("payments/flash")
export class FlashWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post("webhook")
  @HttpCode(200)
  webhook(@Req() req: Request) {
    // Read the complete parsed JSON directly: global DTO whitelisting must not strip signed fields.
    return this.payments.webhook(req.body, req.headers.signature);
  }
}
