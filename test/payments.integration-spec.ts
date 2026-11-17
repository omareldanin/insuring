import { createHmac, randomUUID } from "crypto";
import { PrismaService } from "../src/prisma/prisma.service";
import { PaymentsService } from "../src/app/payments/payments.service";
import { FlashOrder, FlashService } from "../src/app/payments/flash.service";
import { FlashConfig } from "../src/app/payments/flash.config";
import { UpgConfig } from "../src/app/payments/upg.config";
import { UpgService } from "../src/app/payments/upg.service";
import { canonicalFlashPayload } from "../src/app/payments/payment-utils";

// This suite never falls back to DATABASE_URL. Only an explicitly named test schema is allowed.
const databaseUrl = process.env.TEST_DATABASE_URL;
if (
  !databaseUrl ||
  new URL(databaseUrl).searchParams.get("schema") !== "flash_payment_test"
) {
  throw new Error(
    "Set TEST_DATABASE_URL to an isolated database with ?schema=flash_payment_test",
  );
}
const prisma = new PrismaService({
  datasources: { db: { url: databaseUrl } },
  transactionOptions: { maxWait: 15000, timeout: 15000 },
});
const cfg = {
  enabled: true,
  settings: {
    baseUrl: "https://beta-api.useflash.app",
    integrationId: "123",
    webhookSecret: "fixture-secret",
    indexedArrays: false,
  },
} as FlashConfig;
const orders = new Map<string, FlashOrder>();
const flash = {
  getOrder: jest.fn(async (id: string) => orders.get(id) ?? null),
  createOrder: jest.fn(async (input: any) => {
    const order: FlashOrder = {
      id: randomUUID(),
      aggregatorOrderId: input.id,
      amountCents: input.amountCents,
      currency: input.currency,
      status: "pending",
      paymentLink: "https://pay.useflash.app/test",
      createdAt: new Date().toISOString(),
      validityInSeconds: 3600,
    };
    orders.set(input.id, order);
    return order;
  }),
  cancelOrder: jest.fn(async (id: string) => {
    const order = { ...orders.get(id)!, status: "canceled" };
    orders.set(id, order);
    return order;
  }),
};
// These suites cover Flash; UPG is disabled here and covered by src/app/payments/upg.spec.ts.
const upgCfg = { enabled: false } as unknown as UpgConfig;
const service = new PaymentsService(
  prisma,
  flash as unknown as FlashService,
  cfg,
  upgCfg,
  {} as UpgService,
);
let adminId: number,
  userId: number,
  otherId: number,
  companyId: number,
  planId: number;
const admin = () => ({ id: adminId });
const owner = () => ({ id: userId });
const approval = {
  value: "1250.50",
  documentNumber: "INS-100",
  startDate: "2026-11-01",
  endDate: "2027-11-01",
};
const fixture = async (approved = true) => {
  const doc = await prisma.insuranceDocument.create({
    data: { insuranceType: "CAR", userId, companyId, planId },
  });
  if (approved)
    await service.approveDocument(
      doc.id,
      { ...approval, documentNumber: `INS-${doc.id}` },
      admin(),
    );
  return doc;
};
function event(id: string, status = "SUCCEEDED") {
  const order = orders.get(id)!;
  return {
    transactionId: `txn-${id}`,
    integrationId: "123",
    merchantOrderId: id,
    aggregatorOrderId: id,
    order: { id: order.id, amountCents: order.amountCents, currency: "EGP" },
    status,
    paidAmountCents: order.amountCents,
    updatedAt: "1800000000",
  };
}
const signature = (body: unknown) =>
  createHmac("sha256", "fixture-secret")
    .update(canonicalFlashPayload(body))
    .digest("hex");
const send = (body: unknown) => service.webhook(body, signature(body));
const settle = (id: string, currency: string | undefined = "EGP") => {
  orders.set(id, { ...orders.get(id)!, status: "succeeded", currency });
};

beforeAll(async () => {
  await prisma.$connect();
  const suffix = randomUUID();
  const createUser = (role: "ADMIN" | "CLIENT") =>
    prisma.user.create({
      data: {
        name: "Payment test",
        email: `${randomUUID()}@example.invalid`,
        phone: randomUUID(),
        gender: "male",
        password: "unused-test-hash",
        role,
      },
    });
  adminId = (await createUser("ADMIN")).id;
  userId = (await createUser("CLIENT")).id;
  otherId = (await createUser("CLIENT")).id;
  companyId = (
    await prisma.insuranceCompany.create({
      data: {
        name: suffix,
        email: `${suffix}@example.invalid`,
        companyType: "COMMERCIAL",
        insuranceTypes: ["CAR"],
      },
    })
  ).id;
  planId = (
    await prisma.insurancePlan.create({
      data: { name: suffix, insuranceType: "CAR" },
    })
  ).id;
});
afterAll(async () => {
  await prisma.$disconnect();
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("Flash document payments against PostgreSQL", () => {
  it("requires admin approval, an owned document, and an approved amount", async () => {
    const doc = await fixture(false);
    await expect(
      service.approveDocument(doc.id, approval, owner()),
    ).rejects.toThrow("Only admins");
    await expect(
      service.checkout({ documentId: doc.id }, owner()),
    ).rejects.toThrow("approve a final amount");
    await service.approveDocument(doc.id, approval, admin());
    await expect(
      service.checkout({ documentId: doc.id }, { id: otherId }),
    ).rejects.toThrow("does not belong");
    const unchanged = await service.approveDocument(doc.id, approval, admin());
    expect(unchanged.changed).toBe(false);
    expect(unchanged.document.paid).toBe(false);
    expect(unchanged.document.approvedAmountCents).toBe(125050);
  });

  it("creates only one order for concurrent checkout clicks", async () => {
    const doc = await fixture();
    const before = flash.createOrder.mock.calls.length;
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        service.checkout({ documentId: doc.id }, owner()),
      ),
    );
    expect(new Set(responses.map((x) => x.id)).size).toBe(1);
    expect(await prisma.payment.count({ where: { documentId: doc.id } })).toBe(
      1,
    );
    expect(flash.createOrder.mock.calls.length - before).toBe(1);
    expect(
      (await service.status({ documentId: doc.id }, owner())).payment.status,
    ).toBe("PENDING");
  });

  it("recovers a provider timeout with the same id, without a second chargeable order", async () => {
    const doc = await fixture();
    const originalCreate = flash.createOrder.getMockImplementation()!;
    flash.createOrder.mockImplementationOnce(async (input) => {
      await originalCreate(input);
      throw new Error("connection lost");
    });
    const first = await service.checkout({ documentId: doc.id }, owner());
    expect(first.status).toBe("CREATING");
    const calls = flash.createOrder.mock.calls.length;
    const second = await service.checkout({ documentId: doc.id }, owner());
    expect(second.id).toBe(first.id);
    expect(second.status).toBe("PENDING");
    expect(flash.createOrder.mock.calls.length).toBe(calls);
    await expect(
      service.approveDocument(doc.id, { ...approval, value: "2000" }, admin()),
    ).rejects.toThrow("Cancel");
  });

  it("rejects unsigned and mismatched notifications without marking the document paid", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    const body = event(pay.id);
    await expect(service.webhook(body, "00")).rejects.toThrow(
      "Invalid Flash signature",
    );
    expect(
      await prisma.flashPaymentEvent.count({ where: { paymentId: pay.id } }),
    ).toBe(0);
    await expect(send({ ...body, paidAmountCents: 1 })).rejects.toThrow(
      "PAID_AMOUNT_MISMATCH",
    );
    await expect(send({ ...body, integrationId: "another" })).rejects.toThrow(
      "INTEGRATION_MISMATCH",
    );
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
  });

  it("settles once for duplicate callbacks and preserves success after a late failed event", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    settle(pay.id);
    const body = event(pay.id);
    await Promise.all([send(body), send(body), send(body)]);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .status,
    ).toBe("SUCCEEDED");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
    expect(
      await prisma.flashPaymentEvent.count({ where: { paymentId: pay.id } }),
    ).toBe(1);
    await send(event(pay.id, "FAILED"));
    expect(
      await prisma.flashPaymentEvent.count({ where: { paymentId: pay.id } }),
    ).toBe(2);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .status,
    ).toBe("SUCCEEDED");
    expect(
      await prisma.notification.count({
        where: { userId, content: { contains: `INS-${doc.id}` } },
      }),
    ).toBe(1);
    await expect(
      service.checkout({ documentId: doc.id }, owner()),
    ).rejects.toThrow("Already paid");
  });

  it("uses a signed success callback when the lookup omits currency", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    orders.set(pay.id, {
      ...orders.get(pay.id)!,
      status: "succeeded",
      currency: undefined,
    });
    await service.synchronize(pay.id);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .status,
    ).toBe("REVIEW");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    await send(event(pay.id));
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
  });

  it("does not trust a success callback when the authoritative order is still pending", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    await send(event(pay.id));
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    expect(
      (
        await prisma.flashPaymentEvent.findFirst({
          where: { paymentId: pay.id },
        })
      ).state,
    ).toBe("RECEIVED");
    settle(pay.id);
    await service.synchronize(pay.id);
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
  });

  it("retries durable callback processing after a database transaction failure", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    settle(pay.id);
    jest
      .spyOn(prisma, "$transaction")
      .mockRejectedValueOnce(new Error("temporary database error"));
    await send(event(pay.id));
    expect(
      (
        await prisma.flashPaymentEvent.findFirst({
          where: { paymentId: pay.id },
        })
      ).state,
    ).toBe("RECEIVED");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    await service.synchronize(pay.id);
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
  });

  it("recovers a missed webhook through scheduled reconciliation", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    settle(pay.id);
    await prisma.payment.update({
      where: { id: pay.id },
      data: { nextCheckAt: new Date(0) },
    });
    await service.reconcileDue();
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
  });

  it("keeps the same order after a failed transaction and releases it only after confirmed cancellation", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    orders.set(pay.id, { ...orders.get(pay.id)!, status: "failed" });
    await send(event(pay.id, "FAILED"));
    expect((await service.checkout({ documentId: doc.id }, owner())).id).toBe(
      pay.id,
    );
    orders.set(pay.id, { ...orders.get(pay.id)!, status: "pending" });
    await service.cancel(pay.id, owner());
    const canceled = await prisma.payment.findUniqueOrThrow({
      where: { id: pay.id },
    });
    expect(canceled.status).toBe("CANCELED");
    expect(canceled.activeKey).toBeNull();
    expect(
      (await service.checkout({ documentId: doc.id }, owner())).id,
    ).not.toBe(pay.id);
  });

  it("does not create a second order merely because the local link expiry elapsed", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    orders.set(pay.id, {
      ...orders.get(pay.id)!,
      createdAt: "2020-01-01T00:00:00Z",
    });
    const retried = await service.checkout({ documentId: doc.id }, owner());
    expect(retried.id).toBe(pay.id);
    expect(retried.expired).toBe(true);
    expect(retried.paymentLink).toBeNull();
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .activeKey,
    ).not.toBeNull();
  });

  it("retries interrupted cancellation and never exposes its pending link", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    flash.cancelOrder.mockRejectedValueOnce(new Error("timeout"));
    const result = await service.cancel(pay.id, owner());
    expect(result.cancellationPending).toBe(true);
    expect(result.paymentLink).toBeNull();
    await service.synchronize(pay.id);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .status,
    ).toBe("CANCELED");
  });

  it("approves a renewal without changing coverage dates, then activates it exactly once after payment", async () => {
    const doc = await fixture();
    const first = await service.checkout({ documentId: doc.id }, owner());
    settle(first.id);
    await send(event(first.id));
    const renewal = await prisma.insuranceDocumentRenew.create({
      data: { insuranceDocumentId: doc.id },
    });
    const input = {
      value: "1500",
      startDate: "2027-11-01",
      endDate: "2028-11-01",
    };
    await service.approveRenewal(renewal.id, input, admin());
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).endDate.toISOString(),
    ).toBe("2027-11-01T00:00:00.000Z");
    const pay = await service.checkout(
      await service.targetForRenewal(renewal.id),
      owner(),
    );
    settle(pay.id);
    await send(event(pay.id));
    expect(
      (
        await prisma.insuranceDocumentRenew.findUniqueOrThrow({
          where: { id: renewal.id },
        })
      ).paid,
    ).toBe(true);
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).endDate.toISOString(),
    ).toBe("2028-11-01T00:00:00.000Z");
    await send(event(pay.id));
    expect(
      await prisma.notification.count({
        where: { userId, content: { contains: `INS-${doc.id}` } },
      }),
    ).toBe(2);
  });

  it("prevents edits racing with approval and blocks inactive accounts", async () => {
    const doc = await fixture(false);
    const actions = await Promise.allSettled([
      service.approveDocument(doc.id, approval, admin()),
      service.editUnapprovedDocument(doc.id, owner(), (tx) =>
        tx.insuranceDocument.update({
          where: { id: doc.id },
          data: { paidKey: "evidence-only" },
        }),
      ),
    ]);
    expect(actions[0].status).toBe("fulfilled");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    await expect(
      service.editUnapprovedDocument(doc.id, owner(), async () => true),
    ).rejects.toThrow("Approved documents");
    await prisma.user.update({
      where: { id: otherId },
      data: { active: false },
    });
    await expect(
      service.status({ documentId: doc.id }, { id: otherId }),
    ).rejects.toThrow();
  });
});

// Exercise actual Nest guards and JSON handling without loading Firebase, email, or the live app.
import { Test } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { ValidationPipe } from "@nestjs/common";
import request from "supertest";
import { PaymentsModule } from "../src/app/payments/payments.module";

describe("Payment HTTP endpoints", () => {
  let app: any, jwt: JwtService;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        JwtModule.register({ global: true, secret: "test-jwt-only" }),
        PaymentsModule,
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(FlashService)
      .useValue(flash)
      .overrideProvider(FlashConfig)
      .useValue(cfg)
      .overrideProvider(UpgConfig)
      .useValue(upgCfg)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    jwt = module.get(JwtService);
  });
  afterAll(async () => {
    await app.close();
  });

  it("restricts admin history, details, and synchronization to active database admins", async () => {
    const doc = await fixture();
    const payment = await service.checkout({ documentId: doc.id }, owner());
    const clientToken = await jwt.signAsync({ ...owner(), role: "ADMIN" });
    const adminToken = await jwt.signAsync(admin());
    await request(app.getHttpServer()).get("/payments/admin").expect(401);
    await request(app.getHttpServer())
      .get("/payments/admin")
      .set("Authorization", `Bearer ${clientToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/payments/admin/${payment.id}`)
      .set("Authorization", `Bearer ${clientToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/payments/admin/${payment.id}/sync`)
      .set("Authorization", `Bearer ${clientToken}`)
      .expect(403);
    await prisma.user.update({
      where: { id: adminId },
      data: { active: false },
    });
    try {
      await request(app.getHttpServer())
        .get("/payments/admin")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(401);
    } finally {
      await prisma.user.update({
        where: { id: adminId },
        data: { active: true },
      });
    }
  });

  it("validates pagination and filters and returns only matching payments with safe detail fields", async () => {
    const doc = await fixture();
    const first = await service.checkout({ documentId: doc.id }, owner());
    await service.cancel(first.id, owner());
    const second = await service.checkout({ documentId: doc.id }, owner());
    const token = await jwt.signAsync(admin());
    const get = (path: string) =>
      request(app.getHttpServer())
        .get(path)
        .set("Authorization", `Bearer ${token}`);
    for (const query of [
      "page=0",
      "page=no",
      "size=101",
      "status=PAID",
      "type=invalid",
      "documentId=-1",
      "renewalId=1.5",
      `search=${"x".repeat(121)}`,
    ]) {
      await get(`/payments/admin?${query}`).expect(400);
    }
    const listed = await get(
      `/payments/admin?documentId=${doc.id}&size=1`,
    ).expect(200);
    expect(listed.body.total).toBe(2);
    expect(listed.body.totalPages).toBe(2);
    expect(listed.body.counts).toMatchObject({ PENDING: 1, CANCELED: 1 });
    expect(listed.body.data[0].id).toBe(second.id);
    const page2 = await get(
      `/payments/admin?documentId=${doc.id}&size=1&page=2`,
    ).expect(200);
    expect(page2.body.data[0].id).toBe(first.id);
    const filtered = await get(
      `/payments/admin?search=INS-${doc.id}&status=PENDING&type=document`,
    ).expect(200);
    expect(filtered.body.data.map((row: any) => row.id)).toContain(second.id);
    expect(
      filtered.body.data.every(
        (row: any) => row.status === "PENDING" && row.renewalId === null,
      ),
    ).toBe(true);
    const renewals = await get(
      `/payments/admin?documentId=${doc.id}&type=renewal`,
    ).expect(200);
    expect(renewals.body.total).toBe(0);
    const detail = await get(`/payments/admin/${second.id}`).expect(200);
    expect(detail.body.document.user.id).toBe(userId);
    expect(detail.body.canCancel).toBe(true);
    for (const field of [
      "integrationId",
      "apiBaseUrl",
      "leaseToken",
      "activeKey",
    ])
      expect(detail.body).not.toHaveProperty(field);
    expect(detail.body.document.user).not.toHaveProperty("password");
    await get(`/payments/admin/${randomUUID()}`).expect(404);
  });

  it("keeps renewal filters separate from original document payments", async () => {
    const doc = await fixture();
    const original = await service.checkout({ documentId: doc.id }, owner());
    settle(original.id);
    await send(event(original.id));
    const renewal = await prisma.insuranceDocumentRenew.create({ data: { insuranceDocumentId: doc.id } });
    await service.approveRenewal(renewal.id, { value: "1500.25", startDate: "2027-11-01", endDate: "2028-11-01" }, admin());
    const payment = await service.checkout({ documentId: doc.id, renewalId: renewal.id }, owner());
    const token = await jwt.signAsync(admin());
    const get = (query: string) => request(app.getHttpServer()).get(`/payments/admin?${query}`).set("Authorization", `Bearer ${token}`);
    const response = await get(`documentId=${doc.id}&type=renewal`).expect(200);
    expect(response.body.total).toBe(1);
    expect(response.body.data[0].id).toBe(payment.id);
    const exact = await get(`renewalId=${renewal.id}`).expect(200);
    expect(exact.body.total).toBe(1);
    const contradictory = await get(`renewalId=${renewal.id}&type=document`).expect(200);
    expect(contradictory.body.total).toBe(0);
  });

  it("uses Flash to reconcile admin actions, protects review holds, and excludes raw event payloads", async () => {
    const doc = await fixture();
    const payment = await service.checkout({ documentId: doc.id }, owner());
    const token = await jwt.signAsync(admin());
    settle(payment.id);
    const result = await request(app.getHttpServer())
      .post(`/payments/admin/${payment.id}/sync`)
      .set("Authorization", `Bearer ${token}`)
      .send({ status: "CANCELED", paid: false })
      .expect(200);
    expect(result.body.status).toBe("SUCCEEDED");
    expect(result.body.canCancel).toBe(false);
    const body = {
      ...event(payment.id),
      privateMetadata: "must not appear in dashboard",
    };
    await send(body);
    const detail = await service.adminDetail(payment.id, admin());
    expect(detail.eventCount).toBe(1);
    expect(detail.events[0]).not.toHaveProperty("payload");
    expect(JSON.stringify(detail)).not.toContain("privateMetadata");
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: "REVIEW", reviewReason: "REFUND_REQUIRES_REVIEW" },
    });
    await request(app.getHttpServer())
      .post(`/payments/admin/${payment.id}/sync`)
      .set("Authorization", `Bearer ${token}`)
      .expect(409);
    const held = await service.adminDetail(payment.id, admin());
    expect(held.canCancel).toBe(false);
    expect(held.canSync).toBe(false);
  });

  it("authenticates users, ignores client-supplied prices, and accepts HMAC webhooks without JWT", async () => {
    const doc = await fixture();
    const endpoint = `/payments/documents/${doc.id}/checkout`;
    await request(app.getHttpServer()).post(endpoint).expect(401);
    const token = await jwt.signAsync(owner());
    const checkout = await request(app.getHttpServer())
      .post(endpoint)
      .set("Authorization", `Bearer ${token}`)
      .send({ amountCents: 1, currency: "USD", paid: true })
      .expect(201);
    expect(checkout.body.amountCents).toBe(125050);
    const paymentId = checkout.body.id;
    const statusPath = `/payments/documents/${doc.id}/status`;
    await request(app.getHttpServer())
      .get(statusPath)
      .set("Authorization", "Bearer invalid")
      .expect(401);
    settle(paymentId);
    const payload = {
      ...event(paymentId),
      newProviderField: { value: "preserve for signature" },
    };
    await request(app.getHttpServer())
      .post("/payments/flash/webhook")
      .send(payload)
      .expect(401);
    await request(app.getHttpServer())
      .post("/payments/flash/webhook")
      .set("signature", signature(payload))
      .send(payload)
      .expect(200);
    const result = await request(app.getHttpServer())
      .get(statusPath)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(result.body.paid).toBe(true);
  });
});

describe("Provider inconsistencies and recovery", () => {
  it("retains a refund notification until the lookup catches up, then requires review", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    settle(pay.id);
    await send(event(pay.id));
    await send(event(pay.id, "REFUNDED"));
    expect(
      (
        await prisma.flashPaymentEvent.findFirst({
          where: { paymentId: pay.id, status: "refunded" },
        })
      ).state,
    ).toBe("RECEIVED");
    orders.set(pay.id, { ...orders.get(pay.id)!, status: "refunded" });
    await service.synchronize(pay.id);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .lastError,
    ).toBe("REFUND_REQUIRES_REVIEW");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(true);
    await expect(service.listReview(owner())).rejects.toThrow("Only admins");
    expect(
      (await service.listReview(admin())).some((row) => row.id === pay.id),
    ).toBe(true);
  });

  it("does not apply a late success from a canceled order to a replacement approval", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    await service.cancel(pay.id, owner());
    settle(pay.id);
    await send(event(pay.id));
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .lastError,
    ).toBe("CANCELED_ORDER_REPORTED_SUCCESS");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    await service.synchronize(pay.id);
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
    await expect(
      service.checkout({ documentId: doc.id }, owner()),
    ).rejects.toThrow("requires review");
  });

  it("rejects an authoritative order with a mismatched amount or currency", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    orders.set(pay.id, {
      ...orders.get(pay.id)!,
      status: "succeeded",
      currency: "USD",
    });
    await service.synchronize(pay.id);
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: pay.id } }))
        .lastError,
    ).toBe("ORDER_DETAILS_MISMATCH");
    expect(
      (
        await prisma.insuranceDocument.findUniqueOrThrow({
          where: { id: doc.id },
        })
      ).paid,
    ).toBe(false);
  });

  it("recovers an expired worker lease after a crash", async () => {
    const doc = await fixture();
    const pay = await service.checkout({ documentId: doc.id }, owner());
    settle(pay.id);
    await prisma.payment.update({
      where: { id: pay.id },
      data: { leaseToken: "crashed-worker", leaseUntil: new Date(0) },
    });
    await service.synchronize(pay.id);
    const updated = await prisma.payment.findUniqueOrThrow({
      where: { id: pay.id },
    });
    expect(updated.status).toBe("SUCCEEDED");
    expect(updated.leaseToken).toBeNull();
  });
});
