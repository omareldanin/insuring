-- Optional issued-policy PDF for documents and renewals (stored privately, path only).
ALTER TABLE "InsuranceDocument" ADD COLUMN "policyFile" TEXT;
ALTER TABLE "InsuranceDocument" ADD COLUMN "policyFileName" TEXT;
ALTER TABLE "InsuranceDocument" ADD COLUMN "policyFileAt" TIMESTAMP(3);

ALTER TABLE "InsuranceDocumentRenew" ADD COLUMN "policyFile" TEXT;
ALTER TABLE "InsuranceDocumentRenew" ADD COLUMN "policyFileName" TEXT;
ALTER TABLE "InsuranceDocumentRenew" ADD COLUMN "policyFileAt" TIMESTAMP(3);
