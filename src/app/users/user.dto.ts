import {
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from "class-validator";
import { Transform } from "class-transformer";
import { formBool } from "src/middlewares/form-bool";
import { UserGender, UserRole } from "@prisma/client";
import { PartialType } from "@nestjs/mapped-types";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;
const email = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim().toLowerCase() : value;

export class CreateUserDto {
  @Transform(trim)
  @Matches(/^\d{11}$/, { message: "phone must be 11 digits" })
  phone: string;

  @Transform(trim)
  @IsString()
  @Length(2, 100)
  name: string;

  @Transform(email)
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsEnum(UserRole)
  role: UserRole;

  @IsEnum(UserGender)
  gender: UserGender;

  @IsString()
  @IsOptional()
  avatar: string;

  @IsDateString()
  birthDate: string;

  // bcrypt reads at most 72 bytes.
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  password: string;
}

export class UpdateUserDto extends PartialType(CreateUserDto) {
  /** Disabled accounts cannot sign in. */
  @IsOptional()
  @Transform(formBool)
  @IsBoolean()
  active?: boolean;
}
