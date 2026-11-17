import { Type } from "class-transformer";
import {
  IsEnum,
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
