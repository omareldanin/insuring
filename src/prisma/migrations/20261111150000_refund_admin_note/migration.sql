-- Admin message to the customer, kept separate from the customer's claim description.
ALTER TABLE "Refund" ADD COLUMN "adminNote" TEXT;
