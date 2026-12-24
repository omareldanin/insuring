-- AlterEnum: manual payment methods (customer sends proof, admin reviews).
ALTER TYPE "PaymentProvider" ADD VALUE 'PAYMENT_LINK';
ALTER TYPE "PaymentProvider" ADD VALUE 'BANK_TRANSFER';

-- AlterTable: each company's own UPG merchant account. Secret keys are stored encrypted.
ALTER TABLE "InsuranceCompany" ADD COLUMN     "upgEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "upgMerchantId" TEXT,
ADD COLUMN     "upgTerminalId" TEXT,
ADD COLUMN     "upgSecretKey" TEXT,
ADD COLUMN     "upgNotificationKey" TEXT;

-- AlterTable: proof and review of manual payments.
ALTER TABLE "Payment" ADD COLUMN     "proofImage" TEXT,
ADD COLUMN     "proofReference" TEXT,
ADD COLUMN     "submittedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedById" INTEGER,
ADD COLUMN     "rejectionReason" TEXT;
