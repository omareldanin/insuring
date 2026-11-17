import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { FlashConfig } from "./flash.config";
import { FlashService } from "./flash.service";
import {
  FlashWebhookController,
  PaymentsController,
  UpgNotificationController,
} from "./payments.controller";
import { PaymentsScheduler } from "./payments.scheduler";
import { PaymentsService } from "./payments.service";
import { UpgConfig } from "./upg.config";
import { UpgService } from "./upg.service";

@Module({
  imports: [PrismaModule],
  controllers: [
    PaymentsController,
    FlashWebhookController,
    UpgNotificationController,
  ],
  providers: [
    FlashConfig,
    FlashService,
    UpgConfig,
    UpgService,
    PaymentsService,
    PaymentsScheduler,
  ],
  exports: [PaymentsService],
})
export class PaymentsModule {}
