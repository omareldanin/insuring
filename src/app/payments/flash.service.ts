import { Injectable } from "@nestjs/common";
import { FlashConfig } from "./flash.config";
import { record } from "./payment-utils";

export interface FlashOrder {
  id: string;
  aggregatorOrderId: string;
  amountCents: number;
  currency?: string;
  integrationId?: string | number;
  status: string;
  paymentLink?: string;
  createdAt?: string;
  validityInSeconds?: number;
}
export class FlashApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`Flash request failed (${status}, ${code})`);
  }
}

@Injectable()
export class FlashService {
  private token?: { value: string; expiresAt: number; key: string };
  private refreshing?: Promise<string>;
  constructor(private readonly config: FlashConfig) {}

  private async request(
    path: string,
    init: RequestInit,
    authenticated = true,
  ): Promise<any> {
    const settings = this.config.settings;
    const send = async (token?: string) => {
      const response = await fetch(`${settings.baseUrl}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
          "Content-Type": "application/json",
          ...init.headers,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      let body: any;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      if (!response.ok) {
        const code =
          typeof body?.error?.code === "string"
            ? body.error.code
            : "HTTP_ERROR";
        throw new FlashApiError(response.status, code);
      }
      if (!record(body)) throw new FlashApiError(502, "INVALID_RESPONSE");
      return body;
    };
    try {
      return await send(authenticated ? await this.accessToken() : undefined);
    } catch (error) {
      if (
        !authenticated ||
        !(error instanceof FlashApiError) ||
        error.status !== 401
      )
        throw error;
      this.token = undefined;
      return send(await this.accessToken());
    }
  }

  private async accessToken(): Promise<string> {
    const cfg = this.config.settings;
    const key = `${cfg.baseUrl}|${cfg.clientId}`;
    if (this.token?.key === key && this.token.expiresAt > Date.now())
      return this.token.value;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const body = await this.request(
        "/v1/auth/token",
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`,
          },
        },
        false,
      );
      if (
        typeof body.access_token !== "string" ||
        !body.access_token ||
        !Number.isFinite(body.expires_in) ||
        body.expires_in <= 0
      ) {
        throw new FlashApiError(502, "INVALID_TOKEN_RESPONSE");
      }
      this.token = {
        value: body.access_token,
        key,
        expiresAt: Date.now() + Math.max(0, body.expires_in - 60) * 1000,
      };
      return this.token.value;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private order(body: any): FlashOrder {
    const order = body?.order;
    if (
      !record(order) ||
      typeof order.id !== "string" ||
      !order.id ||
      typeof order.aggregatorOrderId !== "string" ||
      !Number.isSafeInteger(order.amountCents) ||
      typeof order.status !== "string"
    ) {
      throw new FlashApiError(502, "INVALID_ORDER_RESPONSE");
    }
    return {
      ...order,
      paymentLink: body.paymentLink ?? order.paymentLink,
    } as unknown as FlashOrder;
  }

  async createOrder(input: {
    id: string;
    documentId: number;
    amountCents: number;
    currency: string;
    phone: string;
  }) {
    const cfg = this.config.settings;
    return this.order(
      await this.request("/v1/orders", {
        method: "POST",
        body: JSON.stringify({
          integrationId: Number(cfg.integrationId),
          aggregatorOrderId: input.id,
          amountCents: input.amountCents,
          currency: input.currency,
          webEnabled: true,
          orderType: "online",
          validity: cfg.validity,
          description: `Insurance document ${input.documentId}`,
          customer: { phone: input.phone },
        }),
      }),
    );
  }

  async getOrder(id: string): Promise<FlashOrder | null> {
    try {
      return this.order(
        await this.request(`/v1/orders/aggregator/${encodeURIComponent(id)}`, {
          method: "GET",
        }),
      );
    } catch (error) {
      if (error instanceof FlashApiError && error.code === "ORDER_NOT_FOUND")
        return null;
      throw error;
    }
  }

  async cancelOrder(id: string) {
    return this.order(
      await this.request("/v1/orders/cancel", {
        method: "POST",
        body: JSON.stringify({
          merchantOrderId: id,
          reason: "Customer requested cancellation",
        }),
      }),
    );
  }
}
