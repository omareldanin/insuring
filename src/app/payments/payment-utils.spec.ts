import {
  canonicalFlashPayload,
  toAmountCents,
  verifyFlashSignature,
} from "./payment-utils";
import { createHmac } from "crypto";

describe("Flash money and signature boundaries", () => {
  it("converts decimal premiums without floating-point drift", () => {
    expect(toAmountCents("1250.50")).toBe(125050);
    expect(toAmountCents("10.29")).toBe(1029);
    expect(toAmountCents("5")).toBe(500);
    expect(toAmountCents("21474836.47")).toBe(2147483647);
  });
  it.each([
    "4.99",
    "21474836.48",
    "1.234",
    "-5",
    "NaN",
    "Infinity",
    "1e3",
    "",
    " 50",
    50,
    null,
  ])("rejects invalid money: %p", (value) => {
    expect(() => toAmountCents(value)).toThrow();
  });
  it("flattens and sorts every field, omitting null/empty strings but preserving zero and false", () => {
    expect(
      canonicalFlashPayload({
        z: null,
        status: "SUCCEEDED",
        order: { currency: "EGP", note: "", amountCents: 500 },
        flag: false,
        fees: 0,
      }),
    ).toBe(
      "fees=0,flag=false,order.amountCents=500,order.currency=EGP,status=SUCCEEDED",
    );
  });
  it("verifies signatures over original casing and rejects tampered/invalid input", () => {
    const original = { status: "SUCCEEDED", order: { amountCents: 500 } };
    const signature = createHmac("sha256", "test-secret")
      .update("order.amountCents=500,status=SUCCEEDED")
      .digest("hex");
    expect(verifyFlashSignature(original, signature, "test-secret")).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(
      verifyFlashSignature(
        { ...original, status: "succeeded" },
        signature,
        "test-secret",
      ),
    ).toBeNull();
    expect(verifyFlashSignature(original, "00", "test-secret")).toBeNull();
    expect(
      verifyFlashSignature(original, signature, "wrong-secret"),
    ).toBeNull();
  });
  it("requires explicit opt-in for the undocumented array encoding", () => {
    expect(() => canonicalFlashPayload({ items: [{ code: "x" }] })).toThrow();
    expect(canonicalFlashPayload({ items: [{ code: "x" }] }, true)).toBe(
      "items.0.code=x",
    );
    expect(() => canonicalFlashPayload({ "order.id": "x" })).toThrow();
  });
});
