import { Injectable } from "@nestjs/common";
import { UpgConfig, UpgMerchant } from "./upg.config";
import { record, upgDateTime, upgSecureHash } from "./payment-utils";

export class UpgApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`UPG request failed (${status}, ${code})`);
  }
}

export interface UpgQr {
  systemReference: string;
  txnId: string;
  qrCode: string;
}

export interface UpgTxnStatus {
  isPaid: boolean;
  systemReference: string | null;
  merchantReference: string | null;
  amountCents: number | null;
  paidThrough: string | null;
  networkReference: string | null;
}

const reference = (value: unknown): string | null =>
  Number.isSafeInteger(value) && (value as number) > 0
    ? String(value)
    : typeof value === "string" && /^\d{1,10}$/.test(value) && Number(value) > 0
      ? String(Number(value))
      : null;
const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

/**
 * UPG Connect APIDirect, Digital/QR acceptance (Integration Guide §2.3–2.5): GenerateQR,
 * RequestToPay and CheckTxnStatus. The RefundTransaction API (§2.3.2) is intentionally
 * not implemented: refunds are disabled in this application.
 */
@Injectable()
export class UpgService {
  private readonly lastStamp = new Map<string, number>();
  constructor(private readonly config: UpgConfig) {}

  /** DateTimeLocalTrxn must be unique per terminal; keep it strictly increasing per terminal within this process. */
  private signed(merchant: UpgMerchant) {
    const cfg = this.config.settings;
    const step = cfg.dateTimeFormat === "YYYYMMDDHHMMSS" ? 1000 : 10;
    const now = Math.max(
      Date.now(),
      (this.lastStamp.get(merchant.identity) ?? 0) + step,
    );
    this.lastStamp.set(merchant.identity, now);
    const DateTimeLocalTrxn = upgDateTime(now, cfg.dateTimeFormat);
    return {
      MerchantId: merchant.merchantId,
      TerminalId: merchant.terminalId,
      DateTimeLocalTrxn,
      SecureHash: upgSecureHash(
        {
          DateTimeLocalTrxn,
          MerchantId: merchant.merchantId,
          TerminalId: merchant.terminalId,
        },
        merchant.secretKey,
      ),
    };
  }

  private async post(url: string, body: Record<string, unknown>) {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    if (!response.ok) throw new UpgApiError(response.status, "HTTP_ERROR");
    if (!record(json)) throw new UpgApiError(502, "INVALID_RESPONSE");
    return json;
  }

  async generateQr(
    merchant: UpgMerchant,
    input: { paymentId: string; amountCents: number },
  ) {
    const cfg = this.config.settings;
    const body = await this.post(`${cfg.baseUrl}/GenerateQR`, {
      AmountTrxn: input.amountCents,
      Currency: "818",
      MerchantReference: input.paymentId,
      TahweelQR: cfg.tahweelQr,
      mVisaQR: cfg.mVisaQr,
      Validity: String(cfg.validityMinutes),
      ...this.signed(merchant),
    });
    if (body.Success !== true) throw new UpgApiError(502, "QR_REJECTED");
    const systemReference = reference(body.SystemReference);
    const qrCode = text(body.ISOQR, 2000);
    if (!systemReference || !qrCode)
      throw new UpgApiError(502, "INVALID_QR_RESPONSE");
    if (
      typeof body.MerchantReference === "string" &&
      body.MerchantReference.trim() &&
      body.MerchantReference.trim() !== input.paymentId
    )
      throw new UpgApiError(502, "QR_REFERENCE_MISMATCH");
    return {
      systemReference,
      txnId: reference(body.TxnId) ?? systemReference,
      qrCode,
    } satisfies UpgQr;
  }

  async checkStatus(
    merchant: UpgMerchant,
    systemReference: string,
  ): Promise<UpgTxnStatus> {
    const cfg = this.config.settings;
    const body = await this.post(`${cfg.baseUrl}/CheckTxnStatus`, {
      SystemReference: Number(systemReference),
      MerchantReference: "",
      ...this.signed(merchant),
    });
    if (body.Success !== true) throw new UpgApiError(502, "STATUS_REJECTED");
    return {
      isPaid: body.IsPaid === true,
      systemReference: reference(body.SystemReference),
      merchantReference: text(body.MerchantReference, 300),
      amountCents:
        Number.isSafeInteger(body.AmountTrxn) && (body.AmountTrxn as number) > 0
          ? (body.AmountTrxn as number)
          : null,
      paidThrough: text(body.PaidThrough, 50),
      networkReference: text(body.NetworkReference, 36),
    };
  }

  /** Tahweel only (§2.3.3). Re-uses the generated QR so no second payable transaction is created. */
  async requestToPay(
    merchant: UpgMerchant,
    input: {
    paymentId: string;
    systemReference: string;
    txnId: string;
    qrCode: string;
    mobileNumber: string;
    },
  ) {
    const cfg = this.config.settings;
    const body = await this.post(cfg.requestToPayUrl, {
      SystemReference: Number(input.systemReference),
      TxnId: Number(input.txnId),
      ISOQR: input.qrCode,
      MobileNumber: input.mobileNumber,
      MerchantReference: input.paymentId,
      ...this.signed(merchant),
    });
    if (body.Success !== true) throw new UpgApiError(502, "R2P_REJECTED");
    const returned = reference(body.SystemReference);
    if (returned && returned !== input.systemReference)
      throw new UpgApiError(502, "R2P_REFERENCE_MISMATCH");
  }
}
