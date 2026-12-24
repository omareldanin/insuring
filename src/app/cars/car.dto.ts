import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { formBool } from "src/middlewares/form-bool";

export const MIN_YEAR = 1900;
export const maxYear = () => new Date().getFullYear() + 2;
const MAX_PRICE = 1_000_000_000;

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim().replace(/\s+/g, " ") : value;

export class CreateCarMakeDto {
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  name: string;
}

export class CreateCarModelDto {
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  name: string;

  @IsInt()
  makeId: number;
}

export class CreateCarYearDto {
  @IsInt()
  @Min(MIN_YEAR)
  year: number;

  @IsInt()
  modelId: number;

  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  minimumPrice: number;
}

export class CreateCarFullDto {
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  make: string;

  @Transform(trim)
  @IsString()
  @Length(1, 80)
  model: string;

  @IsInt()
  @Min(MIN_YEAR)
  year: number;

  /** Suggested car value shown to the customer; 0 means the customer types it. */
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  minimumPrice: number;
}

class YearPriceDto {
  @IsInt()
  @Min(MIN_YEAR)
  year: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  minimumPrice?: number;
}

/** One make and model with several years at once. */
export class CreateCarYearsDto {
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  make: string;

  @Transform(trim)
  @IsString()
  @Length(1, 80)
  model: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(80)
  @ValidateNested({ each: true })
  @Type(() => YearPriceDto)
  years: YearPriceDto[];
}

export class RenameDto {
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  name: string;
}

export class GetCarsDto {
  @IsOptional()
  @IsString()
  make?: string;

  @IsOptional()
  @IsString()
  model?: string;

  @IsOptional()
  @IsInt()
  year?: number;

  /** Make or model name. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(0, 80)
  search?: string;

  /** false: only cars without a suggested price. */
  @IsOptional()
  @Transform(formBool)
  @IsBoolean()
  priced?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20000)
  size?: number = 10;
}

export class UpdateCarFullDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  make?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 80)
  model?: string;

  @IsOptional()
  @IsInt()
  @Min(MIN_YEAR)
  year?: number;

  // Was @Min(1900): a price of 0 ("the customer types it") could never be saved.
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  minimumPrice?: number;
}
