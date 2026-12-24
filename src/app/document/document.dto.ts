import { InsuranceHealthTypeEnum, UserGender } from "@prisma/client";
import {
  IsArray,
  IsDateString,
  Matches,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  IsIn,
  MaxLength,
} from "class-validator";

export const documentSelect = {
  id: true,
  insuranceType: true,
  startDate: true,
  endDate: true,
  confirmed: true,
  paid: true,
  approvedAmountCents: true,
  currency: true,
  paidAt: true,
  paidImage: true,
  paidKey: true,
  documentNumber: true,
  createdAt: true,
  // Issued policy PDF: name and date only (download through a signed link).
  policyFileName: true,
  policyFileAt: true,
  // Latest payment for the document itself (not its renewals): lets the app show
  // "proof under review" or why a proof was rejected without another request.
  payments: {
    where: { renewalId: null },
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: { provider: true, status: true, rejectionReason: true },
  },
  user: {
    select: {
      id: true,
      name: true,
      phone: true,
    },
  },
  company: {
    select: {
      id: true,
      name: true,
      email: true,
      logo: true,
      paymentType: true,
      paymentLink: true,
      bankName: true,
      accountNumber: true,
    },
  },
  plan: {
    select: {
      id: true,
      name: true,
      arName: true,
    },
  },
  carInfo: {
    select: {
      persitage: true,
      price: true,
      finalPrice: true,
      idImage: true,
      carLicence: true,
      driveLicence: true,
      carYear: {
        select: {
          year: true,
          model: {
            select: {
              name: true,
              make: {
                select: {
                  name: true,
                },
              },
            },
          },
        },
      },
    },
  },
  lifeInfo: {
    select: {
      persitage: true,
      price: true,
      finalPrice: true,
      idImage: true,
    },
  },
  healthInfo: {
    select: {
      type: true,
      totalPrice: true,
      groupName: true,
      companyTaxRegister: true,
      companyCommercialRegister: true,
      members: true,
    },
  },
};

export class createCarDocumentDto {
  @IsInt()
  ruleId: number;

  @IsInt()
  carYearId: number;

  @IsOptional()
  @IsString()
  paidKey: string;

  @IsOptional()
  @IsString()
  paidImage?: string;

  @IsOptional()
  @IsString()
  phone: string;

  @IsInt()
  price: number;

  @IsString()
  @IsOptional()
  idFile: string;

  @IsString()
  @IsOptional()
  driveLicenseFile: string;

  @IsString()
  @IsOptional()
  carLicenseFile: string;

  @IsOptional()
  @IsInt()
  offerId: number;
}

export class createLifeDocumentDto {
  @IsInt()
  ruleId: number;

  @IsOptional()
  @IsString()
  paidKey: string;

  @IsOptional()
  @IsString()
  paidImage?: string;

  @IsOptional()
  @IsString()
  phone: string;

  @IsInt()
  price: number;

  @IsString()
  @IsOptional()
  idFile: string;

  @IsOptional()
  @IsInt()
  offerId: number;
}

export class createHealthDocumentDto {
  @IsInt()
  ruleId: number;

  @IsOptional()
  @IsString()
  paidKey: string;

  @IsOptional()
  @IsString()
  paidImage?: string;

  @IsOptional()
  @IsString()
  phone: string;

  @IsInt()
  age: number;

  @IsString()
  @IsOptional()
  idFile: string;

  @IsString()
  @IsOptional()
  avatar: string;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsOptional()
  @IsInt()
  offerId: number;
}

export class CreateGroupHealthDocDto {
  @IsInt()
  planId: number;

  @IsInt()
  companyId: number;

  @IsEnum(InsuranceHealthTypeEnum)
  type: InsuranceHealthTypeEnum;

  @IsOptional()
  @IsString()
  phone: string;

  @IsOptional()
  @IsString()
  paidKey: string;

  @IsOptional()
  @IsString()
  paidImage?: string;

  @IsString()
  @IsOptional()
  groupName: string;

  @IsString()
  @IsOptional()
  companyTaxRegister: string;

  @IsString()
  @IsOptional()
  companyCommercialRegister: string;

  @IsArray()
  @IsNotEmpty()
  members: FamilyMemberDto[];

  @IsOptional()
  @IsInt()
  offerId: number;
}

class FamilyMemberDto {
  @IsInt()
  ruleId: number;

  @IsInt()
  @Min(0)
  age: number;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsString()
  @IsOptional()
  idFile: string;

  @IsString()
  @IsOptional()
  avatar: string;
}

export class CreateRenewDto {
  @IsInt()
  documentId: number;

  @IsOptional()
  @IsString()
  paidKey?: string;
}

export class UpdateRenewDto {
  @IsOptional()
  @IsString()
  paidKey?: string;

  @IsOptional()
  @IsString()
  paidImage?: string;
}

export class CreateRefundDto {
  @IsInt()
  documentId: number;

  @IsString()
  carNumber: string;

  @IsString()
  description: string;

  idImage?: string;
  carLicence?: string;
  driveLicence?: string;
}

export const REFUND_STATUSES = ["processing", "confirmed", "canceled"] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

export class UpdateRefundDto {
  /** Admin only. */
  @IsOptional()
  @IsIn(REFUND_STATUSES)
  status?: RefundStatus;

  /** Admin only: message to the customer. Does not overwrite the claim description. */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  adminNote?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  idImage?: string;

  @IsOptional()
  @IsString()
  carLicence?: string;

  @IsOptional()
  @IsString()
  driveLicence?: string;
}

export class ConfirmRenewalDto {
  @IsDateString()
  startDate: string;

  @IsDateString()
  endDate: string;

  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/)
  value: string;
}

export class updateDocument extends ConfirmRenewalDto {
  @IsString()
  @IsNotEmpty()
  documentNumber: string;
}
