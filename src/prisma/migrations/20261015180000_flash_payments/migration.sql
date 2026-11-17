-- CreateEnum
CREATE TYPE "FlashPaymentStatus" AS ENUM ('CREATING', 'PENDING', 'SUCCEEDED', 'CANCELED', 'REVIEW');

-- CreateEnum
CREATE TYPE "FlashEventState" AS ENUM ('RECEIVED', 'PROCESSED', 'REJECTED');

-- AlterTable
ALTER TABLE "InsuranceDocument" ADD COLUMN     "approvedAmountCents" INTEGER,
ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'EGP',
ADD COLUMN     "paidAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "InsuranceDocumentRenew" ADD COLUMN     "approvedAmountCents" INTEGER,
ADD COLUMN     "approvedEndDate" TIMESTAMP(3),
ADD COLUMN     "approvedStartDate" TIMESTAMP(3),
ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'EGP',
ADD COLUMN     "paidAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "documentId" INTEGER NOT NULL,
    "renewalId" INTEGER,
    "targetKey" TEXT NOT NULL,
    "activeKey" TEXT,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EGP',
    "integrationId" TEXT NOT NULL,
    "apiBaseUrl" TEXT NOT NULL,
    "status" "FlashPaymentStatus" NOT NULL DEFAULT 'CREATING',
    "cancelRequestedAt" TIMESTAMP(3),
    "providerStatus" TEXT,
    "flashOrderId" TEXT,
    "paymentLink" TEXT,
    "expiresAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "lastError" TEXT,
    "reviewReason" TEXT,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlashPaymentEvent" (
    "id" TEXT NOT NULL,
    "eventHash" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "state" "FlashEventState" NOT NULL DEFAULT 'RECEIVED',
    "lastError" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "FlashPaymentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_activeKey_key" ON "Payment"("activeKey");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_flashOrderId_key" ON "Payment"("flashOrderId");

-- CreateIndex
CREATE INDEX "Payment_targetKey_createdAt_idx" ON "Payment"("targetKey", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_status_nextCheckAt_idx" ON "Payment"("status", "nextCheckAt");

-- CreateIndex
CREATE UNIQUE INDEX "FlashPaymentEvent_eventHash_key" ON "FlashPaymentEvent"("eventHash");

-- CreateIndex
CREATE INDEX "FlashPaymentEvent_state_receivedAt_idx" ON "FlashPaymentEvent"("state", "receivedAt");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "InsuranceDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_renewalId_fkey" FOREIGN KEY ("renewalId") REFERENCES "InsuranceDocumentRenew"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashPaymentEvent" ADD CONSTRAINT "FlashPaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Integer minor units and immutable checkout identity.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_positive" CHECK ("amountCents" >= 500);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_active_target" CHECK ("activeKey" IS NULL OR "activeKey" = "targetKey");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_target_identity" CHECK (
  "targetKey" = CASE WHEN "renewalId" IS NULL THEN 'document:' || "documentId"::text ELSE 'renewal:' || "renewalId"::text END
);
ALTER TABLE "InsuranceDocument" ADD CONSTRAINT "InsuranceDocument_approved_amount_positive" CHECK ("approvedAmountCents" IS NULL OR "approvedAmountCents" >= 500);
ALTER TABLE "InsuranceDocumentRenew" ADD CONSTRAINT "InsuranceDocumentRenew_approved_amount_positive" CHECK ("approvedAmountCents" IS NULL OR "approvedAmountCents" >= 500);
