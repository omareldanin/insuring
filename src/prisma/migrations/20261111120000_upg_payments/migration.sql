-- CreateEnum
CREATE TYPE "PaymentProvider" AS ENUM ('FLASH', 'UPG');

-- AlterTable: existing rows are Flash checkouts.
ALTER TABLE "Payment" ADD COLUMN     "provider" "PaymentProvider" NOT NULL DEFAULT 'FLASH',
ADD COLUMN     "providerReference" TEXT,
ADD COLUMN     "providerTxnId" TEXT,
ADD COLUMN     "qrCode" TEXT,
ADD COLUMN     "networkReference" TEXT,
ADD COLUMN     "paidThrough" TEXT;

-- CreateTable
CREATE TABLE "UpgPaymentEvent" (
    "id" TEXT NOT NULL,
    "eventHash" TEXT NOT NULL,
    "paymentId" TEXT,
    "systemReference" TEXT,
    "txnType" INTEGER,
    "payload" JSONB NOT NULL,
    "state" "FlashEventState" NOT NULL DEFAULT 'RECEIVED',
    "lastError" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "UpgPaymentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_provider_providerReference_key" ON "Payment"("provider", "providerReference");

-- CreateIndex
CREATE UNIQUE INDEX "UpgPaymentEvent_eventHash_key" ON "UpgPaymentEvent"("eventHash");

-- CreateIndex
CREATE INDEX "UpgPaymentEvent_state_receivedAt_idx" ON "UpgPaymentEvent"("state", "receivedAt");

-- CreateIndex
CREATE INDEX "UpgPaymentEvent_paymentId_idx" ON "UpgPaymentEvent"("paymentId");

-- AddForeignKey
ALTER TABLE "UpgPaymentEvent" ADD CONSTRAINT "UpgPaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Provider-specific identifiers cannot be mixed on one checkout.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_provider_fields" CHECK (
  ("provider" = 'FLASH' AND "providerReference" IS NULL AND "qrCode" IS NULL)
  OR ("provider" = 'UPG' AND "flashOrderId" IS NULL AND "paymentLink" IS NULL)
);
