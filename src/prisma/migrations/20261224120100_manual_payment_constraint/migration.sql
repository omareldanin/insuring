-- Separate migration: new enum values can only be used after the migration that adds them is committed.
-- Provider-specific identifiers cannot be mixed on one checkout; manual payments carry none.
ALTER TABLE "Payment" DROP CONSTRAINT "Payment_provider_fields";
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_provider_fields" CHECK (
  ("provider" = 'FLASH' AND "providerReference" IS NULL AND "qrCode" IS NULL)
  OR ("provider" = 'UPG' AND "flashOrderId" IS NULL AND "paymentLink" IS NULL)
  OR ("provider" IN ('PAYMENT_LINK', 'BANK_TRANSFER') AND "flashOrderId" IS NULL
      AND "paymentLink" IS NULL AND "providerReference" IS NULL AND "qrCode" IS NULL)
);
