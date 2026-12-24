import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Transform } from "class-transformer";
import { formBool } from "src/middlewares/form-bool";
import {
  CompanyTypeEnum,
  InsuranceTypeEnum,
  PaymentType,
} from "@prisma/client";
import { OmitType, PartialType } from "@nestjs/mapped-types";

export class CreateCompanyDto {
  @IsString()
  name: string;

  @IsString()
  arName: string;

  @IsOptional()
  @IsString()
  logo?: string;

  @IsOptional()
  @IsString()
  link?: string;

  @IsEmail()
  email: string;

  @IsEnum(CompanyTypeEnum)
  companyType: CompanyTypeEnum;

  @IsArray()
  @IsEnum(InsuranceTypeEnum, { each: true })
  insuranceTypes: InsuranceTypeEnum[];

  // -------- Payment methods (any combination; the customer chooses) --------
  /** Older dashboard versions send a single method. Ignored when the fields below are sent. */
  @IsOptional()
  @IsEnum(PaymentType)
  paymentType?: PaymentType;

  /** Company payment page. The customer pays there and sends proof. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  paymentLink?: string;

  /** Bank account for transfers. The customer transfers and sends proof. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  bankName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  accountNumber?: string;

  // -------- The company's own UPG account (QR / wallet payments settle there) --------
  /** Multipart sends strings: "true" / "false". Absent = leave the UPG settings unchanged. */
  @IsOptional()
  @Transform(formBool)
  @IsBoolean()
  upgEnabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(18)
  upgMerchantId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  upgTerminalId?: string;

  /** Hex secret from the bank. Write-only: empty keeps the stored key. Never returned. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  upgSecretKey?: string;

  /** Optional separate key for notifications. Empty keeps the stored one. */
  @IsOptional()
  @IsString()
  @MaxLength(512)
  upgNotificationKey?: string;

  // -------- Plans --------
  @IsOptional()
  @IsString()
  companyPlans: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  plans: {
    planId: number;
    features: string[];
    arFeatures: string[];
  }[];
}

export class UpdateCompanyPlanDto {
  @IsArray()
  features: string[];

  @IsArray()
  arFeatures: string[];
}

export class UpdateCompanyDto extends PartialType(
  OmitType(CreateCompanyDto, ["companyPlans"] as const),
) {}
