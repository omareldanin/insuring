import "reflect-metadata";
import { plainToInstance, Transform } from "class-transformer";
import { IsBoolean, IsOptional, validateSync } from "class-validator";
import { formBool } from "./form-bool";

class Form {
  @IsOptional()
  @Transform(formBool)
  @IsBoolean()
  flag?: boolean;
}

// main.ts uses enableImplicitConversion, which turns "false" into true before @Transform runs.
const read = (flag: unknown) =>
  plainToInstance(Form, flag === undefined ? {} : { flag }, { enableImplicitConversion: true });

describe("formBool", () => {
  it('keeps "false" false under implicit conversion', () => {
    expect(read("false").flag).toBe(false);
    expect(read("true").flag).toBe(true);
    expect(read(false).flag).toBe(false);
  });

  it("treats absent or empty as not sent, and rejects other text", () => {
    expect(read(undefined).flag).toBeUndefined();
    expect(read("").flag).toBeUndefined();
    expect(validateSync(read("maybe"))).toHaveLength(1);
  });
});
