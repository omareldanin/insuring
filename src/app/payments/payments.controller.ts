import {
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
  UseGuards,
} from "@nestjs/common";
import { Request } from "express";
import { JwtAuthGuard } from "../../middlewares/jwt-auth.guard";
import { PaymentActor, PaymentsService } from "./payments.service";
import {
  AdminPaymentsQuery,
  CheckoutDto,
  RequestToPayDto,
} from "./admin-payments.dto";

type AuthenticatedRequest = Request & { user: PaymentActor };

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
