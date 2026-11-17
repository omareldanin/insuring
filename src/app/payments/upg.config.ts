import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { UpgDateTimeFormat, upgHexKey } from "./payment-utils";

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

@Injectable()
export class UpgConfig {
  get enabled() {
    return process.env.UPG_ENABLED === "true";
  }

  get settings() {
    if (!this.enabled)
      throw new ServiceUnavailableException("UPG payments are disabled");
    const required = (key: string) => {
      const value = process.env[key]?.trim();
      if (!value) throw new ServiceUnavailableException(`Missing ${key}`);
      return value;
    };
    const baseUrl = httpsUrl(
      process.env.UPG_BASE_URL?.trim() || UPG_STAGING_BASE_URL,
      "UPG_BASE_URL",
    );
    const merchantId = required("UPG_MERCHANT_ID");
    const terminalId = required("UPG_TERMINAL_ID");
    if (merchantId.length < 11 || merchantId.length > 18)
      throw new ServiceUnavailableException(
        "UPG_MERCHANT_ID must be 11-18 characters",
      );
    if (terminalId.length < 6 || terminalId.length > 8)
      throw new ServiceUnavailableException(
        "UPG_TERMINAL_ID must be 6-8 characters",
      );
    const secretKey = upgHexKey(required("UPG_SECRET_KEY"));
    if (!secretKey)
      throw new ServiceUnavailableException(
        "UPG_SECRET_KEY must be the hex secret from the partner bank",
      );
    const notificationKeyValue =
      process.env.UPG_NOTIFICATION_SECRET_KEY?.trim();
    const notificationKey = notificationKeyValue
      ? upgHexKey(notificationKeyValue)
      : secretKey;
    if (!notificationKey)
      throw new ServiceUnavailableException(
        "UPG_NOTIFICATION_SECRET_KEY must be hex",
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
      merchantId,
      terminalId,
      identity: `${merchantId}:${terminalId}`,
      secretKey,
      notificationKey,
      validityMinutes,
      dateTimeFormat: format,
      tahweelQr,
      mVisaQr,
      requestToPayUrl: r2pOverride
        ? httpsUrl(r2pOverride, "UPG_R2P_URL")
        : `${baseUrl}/RequestToPay`,
    };
  }
}
