import { BadRequestException } from "@nestjs/common";
import { createHash, createHmac, timingSafeEqual } from "crypto";

/** EGP decimal input -> piastres, without binary floating-point rounding. */
export function toAmountCents(value: unknown): number {
  if (typeof value !== "string" || !/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new BadRequestException(
      "value must be an EGP decimal string with at most two decimal places",
    );
  }
  const [whole, fraction = ""] = value.split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (cents < 500n || cents > 2147483647n) {
    throw new BadRequestException(
      "Payment must be between EGP 5 and EGP 21,474,836.47",
    );
  }
  return Number(cents);
}

export function approvalDates(start: string, end: string) {
  const startDate = new Date(start);
  const endDate = new Date(end);
  if (
    !Number.isFinite(startDate.getTime()) ||
    !Number.isFinite(endDate.getTime()) ||
    endDate <= startDate
  ) {
    throw new BadRequestException(
      "A valid startDate and a later endDate are required",
    );
  }
  return { startDate, endDate };
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Flash PDF pp. 12–14. Array encoding is undocumented and opt-in. */
export function canonicalFlashPayload(
  payload: unknown,
  indexedArrays = false,
): string {
  if (!record(payload)) throw new BadRequestException("Invalid Flash payload");
  const fields = new Map<string, string>();
  let visited = 0;
  function visit(value: unknown, path: string, depth: number) {
    if (++visited > 5000 || depth > 20)
      throw new BadRequestException("Flash payload is too complex");
    if (value === null || value === undefined || value === "") return;
    if (Array.isArray(value)) {
      if (!indexedArrays)
        throw new BadRequestException(
          "Flash array signing contract has not been enabled",
        );
      value.forEach((child, i) => visit(child, `${path}.${i}`, depth + 1));
      return;
    }
    if (record(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (
          !key ||
          /[.,=]/.test(key) ||
          ["__proto__", "constructor", "prototype"].includes(key)
        ) {
          throw new BadRequestException("Ambiguous Flash signature key");
        }
        visit(child, path ? `${path}.${key}` : key, depth + 1);
      }
      return;
    }
    if (
      !["string", "number", "boolean"].includes(typeof value) ||
      (typeof value === "number" && !Number.isFinite(value))
    ) {
      throw new BadRequestException("Unsupported Flash signature value");
    }
    fields.set(path, String(value)); // Keep 0 and false; never filter on truthiness.
  }
  visit(payload, "", 0);
  return [...fields.keys()]
    .sort()
    .map((key) => `${key}=${fields.get(key)}`)
    .join(",");
}

export function verifyFlashSignature(
  payload: unknown,
  signature: unknown,
  secret: string,
  indexedArrays = false,
) {
  if (typeof signature !== "string" || !/^[a-f\d]{64}$/i.test(signature))
    return null;
  const canonical = canonicalFlashPayload(payload, indexedArrays);
  const expected = createHmac("sha256", secret)
    .update(canonical, "utf8")
    .digest();
  const received = Buffer.from(signature, "hex");
  if (!timingSafeEqual(expected, received)) return null;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** UPG HMAC-SHA256 (Integration Guide Appendix C/F/G): sorted `name=value` joined by `&`, hex-decoded key, uppercase hex. */
export function upgSecureHash(
  fields: Record<string, string | number | boolean>,
  hexKey: Buffer,
): string {
  const message = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${String(fields[key])}`)
    .join("&");
  return createHmac("sha256", hexKey)
    .update(message, "utf8")
    .digest("hex")
    .toUpperCase();
}

export function upgHexKey(value: string): Buffer | null {
  const key = value.trim();
  if (!/^[a-f\d]+$/i.test(key) || key.length % 2 !== 0 || key.length < 32)
    return null;
  return Buffer.from(key, "hex");
}

function sameHex(a: string, b: string) {
  if (!/^[a-f\d]{64}$/i.test(a) || !/^[a-f\d]{64}$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export type UpgDateTimeFormat = "YYMMDDHHMMSSmm" | "YYYYMMDDHHMMSS";

/** DateTimeLocalTrxn in Cairo local time. Both supported formats are 14 characters, as the guide requires. */
export function upgDateTime(
  time: number,
  format: UpgDateTimeFormat = "YYMMDDHHMMSSmm",
): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(time))
      .map((part) => [part.type, part.value]),
  );
  const base = `${parts.month}${parts.day}${parts.hour}${parts.minute}${parts.second}`;
  if (format === "YYYYMMDDHHMMSS") return `${parts.year}${base}`;
  const centiseconds = String(Math.floor((time % 1000) / 10)).padStart(2, "0");
  return `${parts.year.slice(-2)}${base}${centiseconds}`;
}

function upgFieldValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (["string", "number", "boolean"].includes(typeof value))
    return String(value);
  return null;
}

/**
 * Verifies a UPG notification (Appendix G). The appendix text says "all parameters except SecureHash",
 * while its worked example signs only Amount, Currency, DateTimeLocalTrxn, MerchantId and TerminalId.
 * Both forms require the merchant secret; confirm the one UPG uses in staging.
 * Returns a stable hash of the payload for deduplication, or null when the signature is invalid.
 */
export function verifyUpgNotification(
  payload: unknown,
  hexKey: Buffer,
): string | null {
  if (!record(payload)) return null;
  const signature = payload.SecureHash;
  if (typeof signature !== "string") return null;
  const all: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "SecureHash") continue;
    const text = upgFieldValue(value);
    if (text !== null) all[key] = text;
  }
  const amount = upgFieldValue(payload.Amount ?? payload.AmountTrxn);
  const candidates: Array<Record<string, string>> = [all];
  const exampleFields = {
    Amount: amount,
    Currency: upgFieldValue(payload.Currency),
    DateTimeLocalTrxn: upgFieldValue(payload.DateTimeLocalTrxn),
    MerchantId: upgFieldValue(payload.MerchantId),
    TerminalId: upgFieldValue(payload.TerminalId),
  };
  if (Object.values(exampleFields).every((value) => value !== null))
    candidates.push(exampleFields as Record<string, string>);
  const valid = candidates.some((fields) =>
    sameHex(upgSecureHash(fields, hexKey), signature),
  );
  if (!valid) return null;
  const canonical = Object.keys(all)
    .sort()
    .map((key) => `${key}=${all[key]}`)
    .join("&");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Appendix E transaction types that move money back to the payer. Refunds are not initiated by this backend. */
export const UPG_REVERSAL_TXN_TYPES = new Set([2, 3, 11, 12, 13, 14, 16]);
