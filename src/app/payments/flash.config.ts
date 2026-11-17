import { Injectable, ServiceUnavailableException } from "@nestjs/common";

@Injectable()
export class FlashConfig {
  get enabled() {
    return process.env.FLASH_ENABLED === "true";
  }

  get settings() {
    if (!this.enabled)
      throw new ServiceUnavailableException("Flash payments are disabled");
    const required = (key: string) => {
      const value = process.env[key]?.trim();
      if (!value) throw new ServiceUnavailableException(`Missing ${key}`);
      return value;
    };
    const baseUrl = new URL(required("FLASH_BASE_URL"));
    if (
      baseUrl.protocol !== "https:" ||
      baseUrl.username ||
      baseUrl.password ||
      baseUrl.search ||
      baseUrl.hash
    ) {
      throw new ServiceUnavailableException(
        "FLASH_BASE_URL must be an HTTPS API URL",
      );
    }
    const integrationId = required("FLASH_INTEGRATION_ID");
    if (
      !/^\d+$/.test(integrationId) ||
      !Number.isSafeInteger(Number(integrationId)) ||
      Number(integrationId) <= 0
    ) {
      throw new ServiceUnavailableException(
        "FLASH_INTEGRATION_ID must be a safe integer",
      );
    }
    const validity = Number(process.env.FLASH_VALIDITY_SECONDS || "3600");
    if (!Number.isInteger(validity) || validity < 60 || validity > 86400) {
      throw new ServiceUnavailableException(
        "FLASH_VALIDITY_SECONDS must be between 60 and 86400",
      );
    }
    return {
      baseUrl: baseUrl.toString().replace(/\/$/, ""),
      clientId: required("FLASH_CLIENT_ID"),
      clientSecret: required("FLASH_CLIENT_SECRET"),
      webhookSecret: required("FLASH_WEBHOOK_SECRET"),
      integrationId: String(Number(integrationId)),
      validity,
      indexedArrays: process.env.FLASH_WEBHOOK_INDEXED_ARRAYS === "true",
    };
  }
}
