import { Transform, Type } from "class-transformer";
import { formBool } from "src/middlewares/form-bool";
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { FlashPaymentStatus, PaymentProvider } from "@prisma/client";

export class AdminPaymentsQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  size = 20;

  @IsOptional()
  @IsEnum(FlashPaymentStatus)
  status?: FlashPaymentStatus;

  @IsOptional()
  @IsEnum(PaymentProvider)
  provider?: PaymentProvider;

  @IsOptional()
  @IsIn(["document", "renewal"])
  type?: "document" | "renewal";

  /** Bank transfer / payment link proofs waiting for an admin decision. */
  @IsOptional()
  @Transform(formBool)
  @IsBoolean()
  needsReview?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  documentId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  renewalId?: number;
}

export class CheckoutDto {
  /** Optional. When omitted the first enabled method is used. */
  @IsOptional()
  @IsEnum(PaymentProvider)
  provider?: PaymentProvider;
}

export class RequestToPayDto {
  /** Tahweel wallet mobile number. Defaults to the document owner's phone. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  mobileNumber?: string;
}

/** Multipart form: `method`, optional `reference`, optional file `image`. One of the two is required. */
export class SubmitProofDto {
  @IsIn(["PAYMENT_LINK", "BANK_TRANSFER"])
  method: "PAYMENT_LINK" | "BANK_TRANSFER";

  /** Transaction / transfer number from the bank or wallet receipt. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class RejectProofDto {
  /** Shown to the customer. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;
}
