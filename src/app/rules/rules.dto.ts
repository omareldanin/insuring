import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
import {
  UserGender,
  InsuranceTypeEnum,
  CarRuleType,
  CompanyTypeEnum,
  CarTypeEnum,
} from "@prisma/client";
import { Transform, Type } from "class-transformer";

const MAX_AGE = 150;
const MAX_VALUE = 2_000_000_000;
const MAX_ROWS = 200;
const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

export class GetOffersDto {
  @IsInt()
  @Min(0)
  age: number;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsOptional()
  @IsInt()
  planId: number;

  @IsOptional()
  @IsInt()
  years: number;

  @IsOptional()
  @IsInt()
  price: number;

  @IsOptional()
  @IsInt()
  offerId: number;

  @IsOptional()
  @IsEnum(CompanyTypeEnum)
  companyType: CompanyTypeEnum;
}

class FamilyMemberDto {
  @IsInt()
  @Min(0)
  age: number;

  @IsEnum(UserGender)
  gender: UserGender;
}

export class GetFamilyOffersDto {
  @IsInt()
  planId: number;

  @IsOptional()
  @IsEnum(CompanyTypeEnum)
  companyType: CompanyTypeEnum;

  @IsArray()
  @IsNotEmpty()
  members: FamilyMemberDto[];

  @IsOptional()
  @IsInt()
  offerId: number;
}

class HealthRuleItemDto {
  @IsOptional()
  @IsInt()
  id?: number; // 👈 if exists → update

  @IsInt()
  @Min(0)
  @Max(MAX_AGE)
  from: number;

  @IsInt()
  @Min(0)
  @Max(MAX_AGE)
  to: number;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsEnum(InsuranceTypeEnum)
  insuranceType: InsuranceTypeEnum;

  @IsInt()
  price: number;

  @IsInt()
  planId: number;

  @IsInt()
  insuranceCompanyId: number;

  @IsOptional()
  @IsInt()
  offerId: number;
}

export class CreateHealthRulesDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => HealthRuleItemDto)
  rules: HealthRuleItemDto[];
}

class LifeRuleItemDto {
  @IsOptional()
  @IsInt()
  id?: number;

  @IsInt()
  @Min(0)
  @Max(MAX_AGE)
  from: number;

  @IsInt()
  @Min(0)
  @Max(MAX_AGE)
  to: number;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsEnum(InsuranceTypeEnum)
  insuranceType: InsuranceTypeEnum;

  @IsNumber()
  persitage: number;

  @IsInt()
  @Min(1)
  @Max(100)
  years: number;

  @IsInt()
  planId: number;

  @IsInt()
  insuranceCompanyId: number;

  @IsOptional()
  @IsEnum(CompanyTypeEnum)
  companyType: CompanyTypeEnum;
}

export class CreateLifeRulesDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => LifeRuleItemDto)
  rules: LifeRuleItemDto[];
}

export class DeleteRulesDto {
  @IsArray()
  @ArrayNotEmpty({ message: "ids array must not be empty" })
  @IsInt({ each: true })
  @Min(1, { each: true })
  ids: number[];
}

export class CarGroupItemDto {
  @IsInt()
  makeId: number;

  @IsOptional()
  @IsInt()
  modelId?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  years: number[];
}

export class CarGroupDto {
  @Transform(trim)
  @IsString()
  @Length(1, 60)
  groupName: string;

  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => CarGroupItemDto)
  cars: CarGroupItemDto[];
}

export class CreateCarRuleDto {
  @IsEnum(CarRuleType)
  ruleType: CarRuleType;

  // CarRules.persitage is a Float: 2.25% is a valid rate.
  @IsNumber()
  persitage: number;

  @IsEnum(InsuranceTypeEnum)
  insuranceType: InsuranceTypeEnum;

  @IsEnum(CarTypeEnum)
  type: CarTypeEnum;

  @IsInt()
  planId: number;

  @IsInt()
  insuranceCompanyId: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_VALUE)
  from: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_VALUE)
  to: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CarGroupDto)
  groups: CarGroupDto[];
}

class CarRangeItemDto {
  @IsOptional()
  @IsInt()
  id?: number;

  @IsInt()
  @Min(0)
  @Max(MAX_VALUE)
  from: number;

  @IsInt()
  @Min(0)
  @Max(MAX_VALUE)
  to: number;

  @IsNumber()
  persitage: number;

  @IsEnum(CarTypeEnum)
  type: CarTypeEnum;

  @IsInt()
  planId: number;

  @IsInt()
  insuranceCompanyId: number;
}

/** Several car value ranges saved together (new rows and edits). */
export class CreateCarRangesDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => CarRangeItemDto)
  rules: CarRangeItemDto[];
}

export class UpdateCarGroupDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 60)
  groupName?: string;

  @IsOptional()
  @IsNumber()
  persitage?: number;
}

export class GetCarOffersDto {
  @IsInt()
  makeId: number;

  @IsInt()
  modelId: number;

  @IsInt()
  year: number;

  @IsInt()
  @Min(0)
  price: number;

  @IsInt()
  planId: number;

  @IsOptional()
  @IsInt()
  offerId: number;

  @IsOptional()
  @IsEnum(CompanyTypeEnum)
  companyType: CompanyTypeEnum;

  @IsOptional()
  @IsEnum(CarTypeEnum)
  type: CarTypeEnum;
}
