import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { UpgDateTimeFormat, upgHexKey } from "./payment-utils";
import { decryptSecret } from "./payment-secrets";

/** UPG staging base from the Integration Guide §2.3 (production: https://upg.egyptianbanks.com/cube/paylink.svc/api). */
const UPG_STAGING_BASE_URL =
  "https://upgstagcube.egyptianbanks.com/cube/paylink.svc/api";

function httpsUrl(value: string, key: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ServiceUnavailableException(`${key} must be an HTTPS URL`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ServiceUnavailableException(`${key} must be an HTTPS URL`);
  return url.toString().replace(/\/$/, "");
}

/** One UPG merchant account (MerchantId + TerminalId) and the keys it signs with. */
export interface UpgMerchant {
  merchantId: string;
  terminalId: string;
  /** Stored on each checkout as Payment.integrationId: "merchantId:terminalId". */
  identity: string;
  secretKey: Buffer;
  notificationKey: Buffer;
}

export const validUpgMerchantId = (value: string) =>
  value.length >= 11 && value.length <= 18;
export const validUpgTerminalId = (value: string) =>
  value.length >= 6 && value.length <= 8;

function merchant(
  merchantId: string,
  terminalId: string,
  secret: string | null,
  notification: string | null,
): UpgMerchant | null {
  if (!validUpgMerchantId(merchantId) || !validUpgTerminalId(terminalId))
    return null;
  const secretKey = upgHexKey(secret ?? "");
  if (!secretKey) return null;
  const notificationKey = notification ? upgHexKey(notification) : secretKey;
  if (!notificationKey) return null;
  return {
    merchantId,
    terminalId,
    identity: `${merchantId}:${terminalId}`,
    secretKey,
    notificationKey,
  };
}

/** The company's own UPG account, or null when it has none (or it is switched off / incomplete). */
export function companyUpgMerchant(
  company:
    | {
        upgEnabled?: boolean | null;
        upgMerchantId?: string | null;
        upgTerminalId?: string | null;
        upgSecretKey?: string | null;
        upgNotificationKey?: string | null;
      }
    | null
    | undefined,
): UpgMerchant | null {
  if (!company?.upgEnabled || !company.upgMerchantId || !company.upgTerminalId)
    return null;
  return merchant(
    company.upgMerchantId.trim(),
    company.upgTerminalId.trim(),
    decryptSecret(company.upgSecretKey),
    company.upgNotificationKey
      ? decryptSecret(company.upgNotificationKey)
      : null,
  );
}

@Injectable()
export class UpgConfig {
  get enabled() {
    return process.env.UPG_ENABLED === "true";
  }

  /** Gateway settings shared by every merchant. Merchant credentials live on each company. */
  get settings() {
    if (!this.enabled)
      throw new ServiceUnavailableException("UPG payments are disabled");
    const baseUrl = httpsUrl(
      process.env.UPG_BASE_URL?.trim() || UPG_STAGING_BASE_URL,
      "UPG_BASE_URL",
    );
    const validityMinutes = Number(process.env.UPG_VALIDITY_MINUTES || "30");
    if (
      !Number.isInteger(validityMinutes) ||
      validityMinutes < 5 ||
      validityMinutes > 1440
    )
      throw new ServiceUnavailableException(
        "UPG_VALIDITY_MINUTES must be between 5 and 1440",
      );
    const format = (process.env.UPG_DATETIME_FORMAT ||
      "YYMMDDHHMMSSmm") as UpgDateTimeFormat;
    if (!["YYMMDDHHMMSSmm", "YYYYMMDDHHMMSS"].includes(format))
      throw new ServiceUnavailableException(
        "UPG_DATETIME_FORMAT must be YYMMDDHHMMSSmm or YYYYMMDDHHMMSS",
      );
    const tahweelQr = process.env.UPG_TAHWEEL_QR !== "false";
    const mVisaQr = process.env.UPG_MVISA_QR === "true";
    if (!tahweelQr && !mVisaQr)
      throw new ServiceUnavailableException(
        "Enable UPG_TAHWEEL_QR and/or UPG_MVISA_QR",
      );
    const r2pOverride = process.env.UPG_R2P_URL?.trim();
    return {
      baseUrl,
      validityMinutes,
      dateTimeFormat: format,
      tahweelQr,
      mVisaQr,
      requestToPayUrl: r2pOverride
        ? httpsUrl(r2pOverride, "UPG_R2P_URL")
        : `${baseUrl}/RequestToPay`,
    };
  }

  /**
   * The platform's own merchant from .env (UPG_MERCHANT_ID, UPG_TERMINAL_ID, UPG_SECRET_KEY).
   * Optional and legacy: new checkouts always use the company's account; this one only lets
   * checkouts created before per-company accounts be checked and released.
   */
  get platformMerchant(): UpgMerchant | null {
    if (!this.enabled) return null;
    const merchantId = process.env.UPG_MERCHANT_ID?.trim();
    const terminalId = process.env.UPG_TERMINAL_ID?.trim();
    if (!merchantId || !terminalId) return null;
    return merchant(
      merchantId,
      terminalId,
      process.env.UPG_SECRET_KEY?.trim() || null,
      process.env.UPG_NOTIFICATION_SECRET_KEY?.trim() || null,
    );
  }
}
