import type { TransformFnParams } from "class-transformer";

/**
 * "true"/"false" from multipart forms and query strings.
 * Reads the raw value: with enableImplicitConversion, the value handed to
 * @Transform is already Boolean("false") === true.
 */
export const formBool = ({ obj, key }: TransformFnParams) => {
  const raw = (obj as Record<string, unknown>)[key];
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  if (raw === undefined || raw === "") return undefined;
  return raw; // anything else fails @IsBoolean
};
