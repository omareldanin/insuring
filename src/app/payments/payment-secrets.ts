import { ServiceUnavailableException } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/**
 * Company payment secrets (UPG secret keys) are stored encrypted with AES-256-GCM.
 * PAYMENT_SECRETS_KEY = 32 random bytes as 64 hex characters (openssl rand -hex 32).
 * Losing or changing the key makes the stored secrets unreadable: re-enter them per company.
 */
function secretsKey(): Buffer | null {
  const raw = process.env.PAYMENT_SECRETS_KEY?.trim();
  if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) return null;
  return Buffer.from(raw, "hex");
}

export const paymentSecretsConfigured = () => secretsKey() !== null;

export function encryptSecret(plain: string): string {
  const key = secretsKey();
  if (!key)
    throw new ServiceUnavailableException(
      "PAYMENT_SECRETS_KEY must be set to 64 hex characters before saving payment keys",
    );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    data.toString("base64"),
  ].join(":");
}

/** Null when nothing is stored, the key is missing, or the value was not encrypted with it. */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const key = secretsKey();
  if (!key) return null;
  const [version, iv, tag, data] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !data) return null;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
