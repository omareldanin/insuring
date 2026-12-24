import { createHmac } from "crypto";
import {
  toAmountCents,
  upgDateTime,
  upgHexKey,
  upgSecureHash,
  verifyUpgNotification,
} from "./payment-utils";
import { companyUpgMerchant, UpgConfig, UpgMerchant } from "./upg.config";
import { UpgApiError, UpgService } from "./upg.service";
import { PaymentsService } from "./payments.service";
import { FlashConfig } from "./flash.config";
import { decryptSecret, encryptSecret } from "./payment-secrets";

// Test-only key for the encrypted company secrets.
process.env.PAYMENT_SECRETS_KEY = "ab".repeat(32);

// Keys and expected values below are the worked examples from the UPG Integration Guide appendices.
const APPENDIX_C_KEY =
  "66623430313531632D663137362D346664332D616634392D396531633665336337376230";
const APPENDIX_G_KEY =
  "61666330633832302D303563652D343937632D613238342D393138646432646139613635";

describe("UPG secure hash (Integration Guide appendices)", () => {
  it("matches the Appendix C request example", () => {
    expect(
      upgSecureHash(
        {
          TerminalId: "800022",
          MerchantId: "11000000025",
          DateTimeLocalTrxn: "180829144425",
        },
        upgHexKey(APPENDIX_C_KEY)!,
      ),
    ).toBe(
      "55d537dbcd8c6cf390cc11e1c2e3452a8f73a7a15462a531fa71baa443254677".toUpperCase(),
    );
  });

  it("matches the Appendix F return-URL example", () => {
    expect(
      upgSecureHash(
        {
          ActionCode: "00",
          AuthCode: "013832",
          MerchantReference: "PS_UPG_Merchant",
          Message: "Approved",
          NetworkReference: "1100051762",
          ReceiptNumber: "824201644448",
          Success: true,
          SystemReference: 48879,
        },
        upgHexKey(APPENDIX_C_KEY)!,
      ),
    ).toBe("E702790CF40033492ED731B11CC576E9AADC828F7C610B3F7483F166266B9058");
  });

  it("accepts the Appendix G notification example and rejects tampering", () => {
    const key = upgHexKey(APPENDIX_G_KEY)!;
    const body = {
      MerchantId: "10185175084",
      TerminalId: "7836695",
      DateTimeLocalTrxn: "20210125015820",
      Amount: 200,
      Currency: "818",
      SystemReference: 2245,
      PaidThrough: "Tahweel",
      Message: "Approved",
      SecureHash:
        "A0D8BB1D530E5F1ADCDB01E64436651B9EF121D81AF80880B50543B50BC72A0A",
    };
    const hash = verifyUpgNotification(body, key);
    expect(hash).toMatch(/^[a-f\d]{64}$/);
    // Same notification -> same dedupe hash.
    expect(verifyUpgNotification({ ...body }, key)).toBe(hash);
    expect(verifyUpgNotification({ ...body, Amount: 201 }, key)).toBeNull();
    expect(
      verifyUpgNotification({ ...body, SecureHash: "00".repeat(32) }, key),
    ).toBeNull();
    expect(verifyUpgNotification({ ...body, SecureHash: 5 }, key)).toBeNull();
  });

  it("accepts the all-fields notification form", () => {
    const key = upgHexKey(APPENDIX_C_KEY)!;
    const fields = {
      MerchantId: "11000000025",
      TerminalId: "800022",
      SystemReference: 9,
      TxnType: 6,
    };
    const expected = createHmac("sha256", key)
      .update(
        "MerchantId=11000000025&SystemReference=9&TerminalId=800022&TxnType=6",
      )
      .digest("hex");
    expect(
      verifyUpgNotification({ ...fields, SecureHash: expected }, key),
    ).not.toBeNull();
  });

  it("rejects non-hex or short keys", () => {
    expect(upgHexKey("not-hex")).toBeNull();
    expect(upgHexKey("abcd")).toBeNull();
  });

  it("formats DateTimeLocalTrxn as 14 characters in Cairo time", () => {
    const t = Date.UTC(2026, 10, 11, 10, 5, 9, 470); // 12:05:09.47 Cairo (UTC+2)
    expect(upgDateTime(t)).toBe("26111112050947");
    expect(upgDateTime(t, "YYYYMMDDHHMMSS")).toBe("20261111120509");
  });
});

const settings = {
  baseUrl: "https://upg.test/cube/paylink.svc/api",
  validityMinutes: 30,
  dateTimeFormat: "YYMMDDHHMMSSmm" as const,
  tahweelQr: true,
  mVisaQr: false,
  requestToPayUrl: "https://upg.test/cube/paylink.svc/api/RequestToPay",
};
/** The insurance company's own UPG account (stored encrypted on the company). */
const merchant: UpgMerchant = {
  merchantId: "11000000025",
  terminalId: "800022",
  identity: "11000000025:800022",
  secretKey: upgHexKey(APPENDIX_C_KEY)!,
  notificationKey: upgHexKey(APPENDIX_C_KEY)!,
};
const upgConfig = {
  enabled: true,
  settings,
  platformMerchant: null,
} as unknown as UpgConfig;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("UPG HTTP adapter", () => {
  afterEach(() => jest.restoreAllMocks());

  it("sends the documented GenerateQR body with a valid SecureHash", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url, init) => {
        expect(String(url)).toBe(`${settings.baseUrl}/GenerateQR`);
        const body = JSON.parse(init!.body as string);
        expect(body).toMatchObject({
          AmountTrxn: 125050,
          Currency: "818",
          MerchantReference: "pay-1",
          TahweelQR: true,
          mVisaQR: false,
          Validity: "30",
          MerchantId: "11000000025",
          TerminalId: "800022",
        });
        expect(body.DateTimeLocalTrxn).toMatch(/^\d{14}$/);
        expect(body.SecureHash).toBe(
          upgSecureHash(
            {
              DateTimeLocalTrxn: body.DateTimeLocalTrxn,
              MerchantId: "11000000025",
              TerminalId: "800022",
            },
            merchant.secretKey,
          ),
        );
        return json({
          Success: true,
          ISOQR: "0002010102120216111111",
          SystemReference: 111031,
          TxnId: 111031,
          MerchantReference: "pay-1",
        });
      });
    await expect(
      new UpgService(upgConfig).generateQr(merchant, {
        paymentId: "pay-1",
        amountCents: 125050,
      }),
    ).resolves.toEqual({
      systemReference: "111031",
      txnId: "111031",
      qrCode: "0002010102120216111111",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses a unique DateTimeLocalTrxn for back-to-back requests", async () => {
    const stamps: string[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
      stamps.push(JSON.parse(init!.body as string).DateTimeLocalTrxn);
      return json({ Success: true, IsPaid: false, AmountTrxn: 0 });
    });
    const service = new UpgService(upgConfig);
    await Promise.all([1, 2, 3].map(() => service.checkStatus(merchant, "5")));
    expect(new Set(stamps).size).toBe(3);
  });

  it("parses CheckTxnStatus and rejects unsuccessful responses", async () => {
    jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(
        json({
          Success: true,
          IsPaid: true,
          AmountTrxn: 125050,
          SystemReference: 111031,
          MerchantReference: "pay-1",
          PaidThrough: "Tahweel",
          NetworkReference: "0dce86bb-06b4-4d25-9def-c92c8ff97f78",
        }),
      )
      .mockResolvedValueOnce(json({ Success: false, Message: "x" }))
      .mockResolvedValueOnce(json({}, 500));
    const service = new UpgService(upgConfig);
    await expect(service.checkStatus(merchant, "111031")).resolves.toEqual({
      isPaid: true,
      systemReference: "111031",
      merchantReference: "pay-1",
      amountCents: 125050,
      paidThrough: "Tahweel",
      networkReference: "0dce86bb-06b4-4d25-9def-c92c8ff97f78",
    });
    await expect(
      service.checkStatus(merchant, "111031"),
    ).rejects.toBeInstanceOf(UpgApiError);
    await expect(service.checkStatus(merchant, "111031")).rejects.toMatchObject({
      code: "HTTP_ERROR",
    });
  });

  it("does not implement the UPG refund API", () => {
    const service = new UpgService(upgConfig) as unknown as Record<
      string,
      unknown
    >;
    expect(Object.getOwnPropertyNames(UpgService.prototype)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/refund/i)]),
    );
    expect(service.refundTransaction).toBeUndefined();
  });
});

/** Company 3 has its own UPG account, a payment link and a bank account. */
const companyRow = (overrides: Record<string, unknown> = {}) => ({
  id: 3,
  paymentLink: "https://pay.example.com/insurance",
  bankName: "CIB",
  accountNumber: "100012345678",
  upgEnabled: true,
  upgMerchantId: merchant.merchantId,
  upgTerminalId: merchant.terminalId,
  upgSecretKey: encryptSecret(APPENDIX_C_KEY),
  upgNotificationKey: null,
  ...overrides,
});

/** Minimal in-memory Prisma double for the UPG settlement paths. */
function fakePrisma(approvedAmountCents = 125050, company = companyRow()) {
  const db = {
    payments: new Map<string, any>(),
    companies: new Map<number, any>([[3, company]]),
    docs: new Map<number, any>([
      [
        1,
        {
          id: 1,
          userId: 7,
          companyId: 3,
          partnerId: null,
          salesId: null,
          documentNumber: "INS-1",
          confirmed: true,
          paid: false,
          approvedAmountCents,
          currency: "EGP",
          user: { phone: "01000000000" },
        },
      ],
    ]),
    notifications: [] as any[],
    events: [] as any[],
  };
  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
      if (key === "OR") return value.some((w: any) => matches(row, w));
      if (value && typeof value === "object" && !(value instanceof Date)) {
        if ("lt" in value) return row[key] && row[key] < value.lt;
        if ("in" in value) return value.in.includes(row[key]);
        return true;
      }
      return row[key] === value;
    });
  const client: any = {
    $queryRaw: async () => [{ id: 1 }],
    $transaction: async (fn: any) => fn(client),
    user: {
      // User 1 is an admin; 7 is the policy owner.
      findUnique: async ({ where }: any) => ({
        id: where.id,
        role: where.id === 1 ? "ADMIN" : "CLIENT",
        active: true,
        deleted: false,
      }),
    },
    insuranceCompany: {
      findUnique: async ({ where }: any) => db.companies.get(where.id) ?? null,
      findMany: async ({ where }: any) =>
        [...db.companies.values()].filter((c) => matches(c, where)),
    },
    payment: {
      findUnique: async ({ where, include }: any) => {
        const row = where.id
          ? (db.payments.get(where.id) ?? null)
          : ([...db.payments.values()].find(
              (p) => p.activeKey === where.activeKey,
            ) ?? null);
        // Admin detail reads relations the double does not model.
        return row && include
          ? {
              ...row,
              document: db.docs.get(row.documentId),
              renewal: null,
              events: [],
              upgEvents: [],
              _count: { events: 0, upgEvents: 0 },
            }
          : row;
      },
      findUniqueOrThrow: async ({ where }: any) => {
        const row = db.payments.get(where.id);
        if (!row) throw new Error("not found");
        return { ...row, document: db.docs.get(row.documentId) };
      },
      findFirst: async ({ where }: any) =>
        [...db.payments.values()].find((p) => matches(p, where)) ?? null,
      create: async ({ data }: any) => {
        const row = {
          status: "CREATING",
          providerReference: null,
          providerTxnId: null,
          qrCode: null,
          paidAt: null,
          reviewReason: null,
          cancelRequestedAt: null,
          leaseToken: null,
          leaseUntil: null,
          expiresAt: null,
          paymentLink: null,
          proofImage: null,
          proofReference: null,
          rejectionReason: null,
          ...data,
        };
        db.payments.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = db.payments.get(where.id);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const row of db.payments.values())
          if (matches(row, where)) {
            Object.assign(row, data);
            count++;
          }
        return { count };
      },
    },
    insuranceDocument: {
      findUnique: async ({ where }: any) => db.docs.get(where.id) ?? null,
      findUniqueOrThrow: async ({ where }: any) => db.docs.get(where.id),
      update: async ({ where, data }: any) =>
        Object.assign(db.docs.get(where.id), data),
    },
    insuranceDocumentRenew: { findUniqueOrThrow: async () => null },
    notification: {
      create: async ({ data }: any) => db.notifications.push(data),
    },
    upgPaymentEvent: {
      upsert: async ({ create }: any) => {
        const row = { id: `e${db.events.length}`, ...create };
        db.events.push(row);
        return row;
      },
      update: async ({ where, data }: any) =>
        Object.assign(
          db.events.find((e) => e.id === where.id),
          data,
        ),
      updateMany: async ({ where, data }: any) => {
        db.events
          .filter(
            (e) => e.paymentId === where.paymentId && e.state === where.state,
          )
          .forEach((e) => Object.assign(e, data));
        return { count: 1 };
      },
    },
  };
  return { client, db };
}

describe("UPG checkout and settlement", () => {
  const flashOff = { enabled: false } as unknown as FlashConfig;
  function setup(upg: Partial<UpgService>) {
    const { client, db } = fakePrisma();
    const service = new PaymentsService(
      client,
      {} as any,
      flashOff,
      upgConfig,
      upg as UpgService,
    );
    return { service, db };
  }
  const qr = {
    systemReference: "111031",
    txnId: "111031",
    qrCode: "000201QR",
  };

  it("offers only UPG while Flash is disabled, and no refunds", () => {
    const { service } = setup({});
    expect(service.methods()).toEqual({
      methods: [{ provider: "UPG", type: "QR", requestToPay: true }],
      refundsEnabled: false,
    });
  });

  it("rejects an explicit Flash checkout while Flash is disabled", async () => {
    const { service } = setup({});
    await expect(
      service.checkout({ documentId: 1 }, { id: 7 }, "FLASH"),
    ).rejects.toThrow("FLASH payments are disabled");
  });

  it("creates one QR, settles only after CheckTxnStatus reports it paid", async () => {
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest
        .fn()
        // 1st: the repeated checkout re-checks the open QR; 2nd: explicit sync; 3rd: paid.
        .mockResolvedValueOnce({
          isPaid: false,
          systemReference: "111031",
          merchantReference: null,
          amountCents: null,
          paidThrough: null,
          networkReference: null,
        })
        .mockResolvedValueOnce({
          isPaid: false,
          systemReference: "111031",
          merchantReference: null,
          amountCents: null,
          paidThrough: null,
          networkReference: null,
        })
        .mockResolvedValueOnce({
          isPaid: true,
          systemReference: "111031",
          merchantReference: null,
          amountCents: 125050,
          paidThrough: "Tahweel",
          networkReference: "net-1",
        }),
    };
    const { service, db } = setup(upg);
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    expect(view).toMatchObject({
      provider: "UPG",
      status: "PENDING",
      qrCode: "000201QR",
      paymentLink: null,
      canRequestToPay: true,
    });
    // Repeated checkout re-uses the open QR.
    const again = await service.checkout({ documentId: 1 }, { id: 7 });
    expect(again.id).toBe(view.id);
    expect(upg.generateQr).toHaveBeenCalledTimes(1);
    await service.synchronize(view.id);
    expect(db.docs.get(1).paid).toBe(false);
    await service.synchronize(view.id);
    const payment = db.payments.get(view.id);
    expect(payment).toMatchObject({
      status: "SUCCEEDED",
      qrCode: null,
      paidThrough: "Tahweel",
    });
    expect(db.docs.get(1).paid).toBe(true);
    expect(db.notifications).toHaveLength(1);
  });

  it("puts a paid amount mismatch into permanent review", async () => {
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn().mockResolvedValue({
        isPaid: true,
        systemReference: "111031",
        merchantReference: null,
        amountCents: 100,
        paidThrough: null,
        networkReference: null,
      }),
    };
    const { service, db } = setup(upg);
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "REVIEW",
      reviewReason: "PAID_AMOUNT_MISMATCH",
    });
    expect(db.docs.get(1).paid).toBe(false);
  });

  it("releases an expired, confirmed-unpaid QR so a new checkout is possible", async () => {
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn().mockResolvedValue({
        isPaid: false,
        systemReference: "111031",
        merchantReference: null,
        amountCents: null,
        paidThrough: null,
        networkReference: null,
      }),
    };
    const { service, db } = setup(upg);
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    db.payments.get(view.id).expiresAt = new Date(Date.now() - 6 * 60 * 1000);
    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "CANCELED",
      activeKey: null,
      qrCode: null,
      providerStatus: "expired",
    });
  });

  it("keeps a canceled-but-unexpired QR pending and hidden until it expires", async () => {
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn().mockResolvedValue({
        isPaid: false,
        systemReference: "111031",
        merchantReference: null,
        amountCents: null,
        paidThrough: null,
        networkReference: null,
      }),
    };
    const { service, db } = setup(upg);
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    const canceled = await service.cancel(view.id, { id: 7 });
    expect(canceled).toMatchObject({
      status: "PENDING",
      qrCode: null,
      cancellationPending: true,
      canRequestToPay: false,
    });
    expect(db.payments.get(view.id).activeKey).toBe("document:1");
  });

  it("flags a reported refund for manual review instead of processing it", async () => {
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn(),
    };
    const { service, db } = setup(upg);
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    const body: Record<string, unknown> = {
      MerchantId: "11000000025",
      TerminalId: "800022",
      SystemReference: 111031,
      TxnType: 12,
      DateTimeLocalTrxn: "26111112050947",
      Amount: 125050,
      Currency: "818",
    };
    body.SecureHash = upgSecureHash(
      {
        Amount: 125050,
        Currency: "818",
        DateTimeLocalTrxn: "26111112050947",
        MerchantId: "11000000025",
        TerminalId: "800022",
      },
      merchant.notificationKey,
    );
    await expect(service.upgNotification(body)).resolves.toEqual({
      Message: "Approved",
      Success: true,
    });
    expect(db.payments.get(view.id)).toMatchObject({
      status: "REVIEW",
      reviewReason: "REFUND_REQUIRES_REVIEW",
    });
    expect(upg.checkStatus).not.toHaveBeenCalled();
    await expect(
      service.upgNotification({ ...body, SecureHash: "00".repeat(32) }),
    ).rejects.toThrow("Invalid UPG signature");
  });
});

describe("EGP → piastres on the way to UPG", () => {
  afterEach(() => jest.restoreAllMocks());

  it("an approved premium of 5 EGP is stored, sent and settled as 500 piastres", async () => {
    // Admin types "5" in the approval form.
    const cents = toAmountCents("5");
    expect(cents).toBe(500);

    const sent: Record<string, unknown>[] = [];
    jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(init!.body as string);
      sent.push(body);
      return String(url).endsWith("/GenerateQR")
        ? json({
            Success: true,
            ISOQR: "000201QR",
            SystemReference: 777,
            TxnId: 777,
            MerchantReference: body.MerchantReference,
          })
        : json({
            Success: true,
            IsPaid: true,
            AmountTrxn: 500,
            SystemReference: 777,
            PaidThrough: "Tahweel",
          });
    });

    const { client, db } = fakePrisma(cents);
    const service = new PaymentsService(
      client,
      {} as any,
      { enabled: false } as unknown as FlashConfig,
      upgConfig,
      new UpgService(upgConfig),
    );

    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    expect(view.amountCents).toBe(500); // dashboard shows 500 / 100 = 5.00 EGP
    expect(sent[0]).toMatchObject({ AmountTrxn: 500, Currency: "818" });

    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "SUCCEEDED",
      amountCents: 500,
    });
    expect(db.docs.get(1).paid).toBe(true);
  });

  it.each([
    ["5.5", 550],
    ["5.05", 505],
    ["1250.50", 125050],
  ])("%s EGP → %d piastres", (value, expected) => {
    expect(toAmountCents(value)).toBe(expected);
  });

  it("rejects amounts below 5 EGP", () => {
    expect(() => toAmountCents("4.99")).toThrow();
  });
});

describe("UPG CheckTxnStatus references after payment", () => {
  const qr = { systemReference: "111031", txnId: "111031", qrCode: "000201QR" };
  const paid = (overrides: Partial<Record<string, unknown>> = {}) => ({
    isPaid: true,
    systemReference: "111031",
    merchantReference: null,
    amountCents: 125050,
    paidThrough: "Tahweel",
    networkReference: "net-1",
    ...overrides,
  });
  function setup(status: ReturnType<typeof paid>) {
    const { client, db } = fakePrisma();
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn().mockResolvedValue(status),
    };
    const service = new PaymentsService(
      client,
      {} as any,
      { enabled: false } as unknown as FlashConfig,
      upgConfig,
      upg as unknown as UpgService,
    );
    return { service, db, upg };
  }

  it("settles when UPG reports the payment transaction's own SystemReference", async () => {
    const { service, db } = setup(paid({ systemReference: "998877" }));
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "SUCCEEDED",
      providerReference: "111031",
    });
    expect(db.docs.get(1).paid).toBe(true);
  });

  it("accepts our MerchantReference regardless of letter case", async () => {
    const { client, db } = fakePrisma();
    const upg = {
      generateQr: jest.fn().mockResolvedValue(qr),
      checkStatus: jest.fn(),
    };
    const service = new PaymentsService(
      client,
      {} as any,
      { enabled: false } as unknown as FlashConfig,
      upgConfig,
      upg as unknown as UpgService,
    );
    upg.checkStatus.mockResolvedValue({ ...paid(), isPaid: false });
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    upg.checkStatus.mockResolvedValue(
      paid({ merchantReference: ` ${view.id.toUpperCase()} ` }),
    );
    await service.synchronize(view.id);
    expect(db.payments.get(view.id).status).toBe("SUCCEEDED");
  });

  it("still stops on a different MerchantReference, with its own code", async () => {
    const { service, db } = setup(paid({ merchantReference: "someone-else" }));
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "REVIEW",
      lastError: "MERCHANT_REFERENCE_MISMATCH",
      reviewReason: null, // not permanent: re-checked automatically
    });
    expect(db.docs.get(1).paid).toBe(false);
  });

  it("a payment stuck in ORDER_DETAILS_MISMATCH settles on the next check", async () => {
    const { service, db } = setup(paid({ systemReference: "998877" }));
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    // State left behind by the previous version of the check.
    Object.assign(db.payments.get(view.id), {
      status: "REVIEW",
      lastError: "ORDER_DETAILS_MISMATCH",
      reviewReason: null,
    });
    await service.synchronize(view.id);
    expect(db.payments.get(view.id)).toMatchObject({
      status: "SUCCEEDED",
      lastError: null,
    });
    expect(db.docs.get(1).paid).toBe(true);
  });
});

describe("Company payment methods", () => {
  const flashOff = { enabled: false } as unknown as FlashConfig;
  const qr = { systemReference: "111031", txnId: "111031", qrCode: "000201QR" };
  function setup(company = companyRow(), upg: Partial<UpgService> = {}) {
    const { client, db } = fakePrisma(125050, company);
    const service = new PaymentsService(
      client,
      {} as any,
      flashOff,
      upgConfig,
      upg as UpgService,
    );
    return { service, db };
  }

  it("keeps company keys encrypted and unreadable without the right key", () => {
    const stored = encryptSecret(APPENDIX_C_KEY);
    expect(stored).not.toContain(APPENDIX_C_KEY);
    expect(decryptSecret(stored)).toBe(APPENDIX_C_KEY);
    expect(decryptSecret(`${stored.slice(0, -4)}AAAA`)).toBeNull();
    expect(companyUpgMerchant(companyRow())).toMatchObject({
      identity: "11000000025:800022",
    });
    expect(companyUpgMerchant(companyRow({ upgEnabled: false }))).toBeNull();
    expect(
      companyUpgMerchant(companyRow({ upgSecretKey: "not-encrypted" })),
    ).toBeNull();
  });

  it("lists every method the company offers, with its payment details", async () => {
    const { service } = setup();
    const status = await service.status({ documentId: 1 }, { id: 7 });
    expect(status.methods).toEqual([
      { provider: "UPG", type: "QR", requestToPay: true },
      {
        provider: "PAYMENT_LINK",
        type: "MANUAL",
        requestToPay: false,
        paymentLink: "https://pay.example.com/insurance",
      },
      {
        provider: "BANK_TRANSFER",
        type: "MANUAL",
        requestToPay: false,
        bankName: "CIB",
        accountNumber: "100012345678",
      },
    ]);
  });

  it("creates the QR on the company's own UPG account", async () => {
    const generateQr = jest.fn().mockResolvedValue(qr);
    const { service, db } = setup(companyRow(), { generateQr });
    const view = await service.checkout({ documentId: 1 }, { id: 7 });
    expect(generateQr.mock.calls[0][0]).toMatchObject({
      merchantId: "11000000025",
      terminalId: "800022",
    });
    expect(db.payments.get(view.id).integrationId).toBe("11000000025:800022");
  });

  it("offers no online checkout to a company without a UPG account", async () => {
    const { service } = setup(companyRow({ upgEnabled: false }));
    const status = await service.status({ documentId: 1 }, { id: 7 });
    expect(status.methods.map((m) => m.provider)).toEqual([
      "PAYMENT_LINK",
      "BANK_TRANSFER",
    ]);
    await expect(
      service.checkout({ documentId: 1 }, { id: 7 }),
    ).rejects.toThrow("No online payment method is set up for this company");
  });

  it("rejects a notification for a merchant that is not one of our companies", async () => {
    const { service } = setup();
    await expect(
      service.upgNotification({
        MerchantId: "19999999999",
        TerminalId: "999999",
        SecureHash: "00".repeat(32),
      }),
    ).rejects.toThrow("MERCHANT_MISMATCH");
  });

  it("bank transfer: proof waits for the admin, approval activates the policy", async () => {
    const { service, db } = setup();
    const view = await service.submitProof({ documentId: 1 }, { id: 7 }, {
      method: "BANK_TRANSFER",
      reference: " TRX-889 ",
      image: "uploads/payments/1.jpg",
    });
    expect(view).toMatchObject({
      provider: "BANK_TRANSFER",
      status: "PENDING",
      proofReference: "TRX-889",
      proofImage: "uploads/payments/1.jpg",
      qrCode: null,
    });
    expect(db.docs.get(1).paid).toBe(false);
    // A second proof or an online checkout waits for the decision.
    await expect(
      service.submitProof({ documentId: 1 }, { id: 7 }, {
        method: "PAYMENT_LINK",
        reference: "X",
      }),
    ).rejects.toThrow("Your payment proof is under review");
    await expect(
      service.checkout({ documentId: 1 }, { id: 7 }),
    ).rejects.toThrow("Your payment proof is under review");
    // Customers cannot approve their own proof.
    await expect(service.adminApprove(view.id, { id: 7 })).rejects.toThrow(
      "Only admins",
    );
    await service.adminApprove(view.id, { id: 1 });
    expect(db.payments.get(view.id)).toMatchObject({
      status: "SUCCEEDED",
      reviewedById: 1,
    });
    expect(db.docs.get(1).paid).toBe(true);
    await expect(service.adminApprove(view.id, { id: 1 })).rejects.toThrow(
      "already reviewed",
    );
  });

  it("a rejected proof tells the customer why and can be sent again", async () => {
    const { service, db } = setup();
    const view = await service.submitProof({ documentId: 1 }, { id: 7 }, {
      method: "PAYMENT_LINK",
      reference: "123",
    });
    await service.adminReject(view.id, "No transfer with this number", {
      id: 1,
    });
    expect(db.payments.get(view.id)).toMatchObject({
      status: "CANCELED",
      activeKey: null,
      rejectionReason: "No transfer with this number",
    });
    expect(db.docs.get(1).paid).toBe(false);
    expect(db.notifications.at(-1)).toMatchObject({ userId: 7 });
    const again = await service.submitProof({ documentId: 1 }, { id: 7 }, {
      method: "PAYMENT_LINK",
      image: "uploads/payments/2.png",
    });
    expect(again.status).toBe("PENDING");
  });

  it("needs a screenshot or a transaction number, and a method the company offers", async () => {
    const { service } = setup(companyRow({ paymentLink: null }));
    await expect(
      service.submitProof({ documentId: 1 }, { id: 7 }, {
        method: "BANK_TRANSFER",
        reference: "  ",
      }),
    ).rejects.toThrow("screenshot or the transaction number");
    await expect(
      service.submitProof({ documentId: 1 }, { id: 7 }, {
        method: "PAYMENT_LINK",
        reference: "1",
      }),
    ).rejects.toThrow("does not accept this payment method");
    await expect(
      service.submitProof({ documentId: 1 }, { id: 7 }, {
        method: "UPG",
        reference: "1",
      }),
    ).rejects.toThrow("only sent for bank transfers");
  });

  it("checks a checkout made before per-company accounts with the platform account", async () => {
    const { client, db } = fakePrisma(125050, companyRow({ upgEnabled: false }));
    const checkStatus = jest.fn().mockResolvedValue({
      isPaid: true,
      systemReference: "555",
      merchantReference: null,
      amountCents: 125050,
      paidThrough: "Tahweel",
      networkReference: null,
    });
    const platform: UpgMerchant = { ...merchant, identity: "10000000000:700000", merchantId: "10000000000", terminalId: "700000" };
    const service = new PaymentsService(
      client,
      {} as any,
      flashOff,
      { ...upgConfig, settings, enabled: true, platformMerchant: platform } as unknown as UpgConfig,
      { checkStatus } as unknown as UpgService,
    );
    db.payments.set("legacy-1", {
      id: "legacy-1",
      documentId: 1,
      renewalId: null,
      targetKey: "document:1",
      activeKey: "document:1",
      amountCents: 125050,
      currency: "EGP",
      provider: "UPG",
      integrationId: platform.identity,
      apiBaseUrl: settings.baseUrl,
      status: "PENDING",
      providerReference: "555",
      providerTxnId: "555",
      qrCode: "000201QR",
      paidAt: null,
      reviewReason: null,
      cancelRequestedAt: null,
      leaseToken: null,
      leaseUntil: null,
      expiresAt: new Date(Date.now() + 60000),
    });
    await service.synchronize("legacy-1");
    expect(checkStatus.mock.calls[0][0]).toBe(platform);
    expect(db.payments.get("legacy-1").status).toBe("SUCCEEDED");
  });
});
