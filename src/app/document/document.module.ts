import { PaymentsModule } from "../payments/payments.module";
import { Module } from "@nestjs/common";
import { DocumentService } from "./document.service";
import { DocumentController } from "./document.controller";
import { PolicyFileService } from "./policy-file.service";
import { NotificationModule } from "../notification/notification.module";
import { EmailModule } from "../email/email.module";

@Module({
  imports: [NotificationModule, EmailModule, PaymentsModule],
  providers: [DocumentService, PolicyFileService],
  controllers: [DocumentController],
})
export class DocumentModule {}
