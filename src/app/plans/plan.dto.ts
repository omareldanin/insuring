import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from "class-validator";
import { Transform } from "class-transformer";
import { InsuranceTypeEnum } from "@prisma/client";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;
const trimAll = ({ value }: { value: unknown }) =>
  Array.isArray(value)
    ? value.map((v) => (typeof v === "string" ? v.trim() : v))
    : value;

export class CreatePlanDto {
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  name: string;

  @Transform(trim)
  @IsString()
  @Length(1, 100)
  arName: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  hint: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  arHint: string;

  @IsBoolean()
  recommend: boolean;

  @IsBoolean()
  forHealthGroups: boolean;

  @IsOptional()
  @Transform(trimAll)
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  description?: string[];

  @IsOptional()
  @Transform(trimAll)
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  arDescription?: string[];

  @IsEnum(InsuranceTypeEnum)
  insuranceType: InsuranceTypeEnum;
}

export class UpdatePlanDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  arName?: string;

  @IsOptional()
  @Transform(trimAll)
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  description?: string[];

  @IsOptional()
  @Transform(trimAll)
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  arDescription?: string[];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  hint?: string;

  @IsOptional()
  @IsBoolean()
  forHealthGroups?: boolean;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  arHint?: string;

  @IsOptional()
  @IsBoolean()
  recommend?: boolean;

  @IsOptional()
  @IsEnum(InsuranceTypeEnum)
  insuranceType?: InsuranceTypeEnum;
}
