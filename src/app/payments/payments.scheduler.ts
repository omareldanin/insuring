import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { PaymentsService } from "./payments.service";

@Injectable()
export class PaymentsScheduler {
  private readonly logger = new Logger(PaymentsScheduler.name);
  constructor(private readonly payments: PaymentsService) {}

  @Cron(CronExpression.EVERY_MINUTE, { waitForCompletion: true })
  async reconcile() {
    try {
      await this.payments.reconcileDue();
    } catch {
      this.logger.error(
        "Payment reconciliation failed; the next scheduled run will retry",
      );
    }
  }
}
