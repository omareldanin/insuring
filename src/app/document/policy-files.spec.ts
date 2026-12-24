jest.mock("src/config", () => ({ env: { ACCESS_TOKEN_SECRET: "test-secret" } }));
jest.mock("../notification/notification.service", () => ({ NotificationService: class {} }));
import { HttpException } from "@nestjs/common";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  assertPdf,
  displayName,
  POLICY_DIR,
  POLICY_LINK_TTL_MS,
  signPolicyLink,
  verifyPolicyLink,
} from "./policy-files";
import { PolicyFileService } from "./policy-file.service";

type Row = Record<string, any>;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const r = (e as HttpException).getResponse?.() as Row | undefined;
    return r?.code ?? (e as Error).message;
  }
  return "ok";
};

describe("Signed policy links", () => {
  it("opens within 10 minutes and not after, and refuses tampered links", () => {
    const now = Date.UTC(2026, 11, 24, 12);
    const { token } = signPolicyLink("s", "document", 7, now);
    expect(verifyPolicyLink("s", token, now + 60_000)).toEqual({ kind: "document", id: 7 });
    expect(verifyPolicyLink("s", token, now + POLICY_LINK_TTL_MS + 1)).toBeNull();
    expect(verifyPolicyLink("other-secret", token, now)).toBeNull();
    const [payload, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ k: "document", i: 8, e: now + 1e6 })).toString("base64url");
    expect(verifyPolicyLink("s", `${forged}.${sig}`, now)).toBeNull();
    expect(verifyPolicyLink("s", `${payload}.`, now)).toBeNull();
    expect(verifyPolicyLink("s", "garbage", now)).toBeNull();
  });
});

describe("Policy file checks", () => {
  it("keeps Arabic file names readable and always ends in .pdf", () => {
    const latin1 = Buffer.from("وثيقة أحمد.pdf", "utf8").toString("latin1");
    expect(displayName(latin1)).toBe("وثيقة أحمد.pdf");
    expect(displayName('a"b/c')).toBe("a b c.pdf");
  });

  it("rejects a file that only pretends to be a PDF and deletes it", async () => {
    mkdirSync(POLICY_DIR, { recursive: true });
    const fake = join(POLICY_DIR, "fake-test.pdf");
    writeFileSync(fake, "<html>not a pdf</html>");
    expect(await code(assertPdf({ path: fake, filename: "fake-test.pdf" } as any))).toBe(
      "POLICY_FILE_NOT_PDF",
    );
    expect(existsSync(fake)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "pdf-"));
    const real = join(dir, "ok.pdf");
    writeFileSync(real, "%PDF-1.7\n...");
    await expect(assertPdf({ path: real, filename: "ok.pdf" } as any)).resolves.toBeUndefined();
  });
});

describe("Who can open the policy file", () => {
  function setup(role: string, docOverrides: Row = {}) {
    const doc = {
      id: 1,
      confirmed: true,
      documentNumber: "P-1",
      userId: 5,
      paid: false,
      policyFile: "abc.pdf",
      policyFileName: "وثيقة.pdf",
      ...docOverrides,
    };
    const prisma: Row = {
      insuranceDocument: {
        findUnique: jest.fn(async () => doc),
        update: jest.fn(async ({ data }) => Object.assign(doc, data)),
      },
      user: { findUnique: jest.fn(async () => ({ role, active: true, deleted: false })) },
    };
    const payments = { assertDocumentAccess: jest.fn(async () => doc) };
    const notifications = { sendNotification: jest.fn(async () => undefined) };
    const service = new PolicyFileService(prisma as any, payments as any, notifications as any);
    return { service, doc, notifications, payments };
  }

  it("the customer only after payment; the admin always", async () => {
    expect(await code(setup("CLIENT").service.link("document", 1, { id: 5 } as any))).toBe(
      "POLICY_FILE_UNPAID",
    );
    const paid = await setup("CLIENT", { paid: true }).service.link("document", 1, { id: 5 } as any);
    expect(paid.path).toMatch(/^document\/files\/policy\/.+\..+$/);
    expect(paid.name).toBe("وثيقة.pdf");
    expect(await code(setup("ADMIN").service.link("document", 1, { id: 1 } as any))).toBe("ok");
  });

  it("checks document access first (another customer gets nothing)", async () => {
    const { service, payments } = setup("CLIENT", { paid: true });
    payments.assertDocumentAccess.mockRejectedValueOnce(new Error("Forbidden"));
    expect(await code(service.link("document", 1, { id: 9 } as any))).toBe("Forbidden");
  });

  it("says when no file was uploaded", async () => {
    expect(await code(setup("ADMIN", { policyFile: null }).service.link("document", 1, { id: 1 } as any))).toBe(
      "POLICY_FILE_MISSING",
    );
  });

  it("only admins upload, and a refused upload is deleted from disk", async () => {
    mkdirSync(POLICY_DIR, { recursive: true });
    const path = join(POLICY_DIR, "refused-test.pdf");
    writeFileSync(path, "%PDF-1.4");
    const { service } = setup("CLIENT");
    expect(
      await code(
        service.attach("document", 1, { path, filename: "refused-test.pdf", originalname: "x.pdf" } as any, { id: 5 } as any, { notify: true }),
      ),
    ).toBe("FORBIDDEN");
    expect(existsSync(path)).toBe(false);
  });

  it("refuses a file for a request that is not approved yet", async () => {
    mkdirSync(POLICY_DIR, { recursive: true });
    const path = join(POLICY_DIR, "unapproved-test.pdf");
    writeFileSync(path, "%PDF-1.4");
    const { service } = setup("ADMIN", { confirmed: false });
    expect(
      await code(
        service.attach("document", 1, { path, filename: "unapproved-test.pdf", originalname: "x.pdf" } as any, { id: 1 } as any, { notify: false }),
      ),
    ).toBe("POLICY_FILE_NOT_APPROVED");
    expect(existsSync(path)).toBe(false);
  });

  it("tells the customer only when the policy is already paid", async () => {
    mkdirSync(POLICY_DIR, { recursive: true });
    for (const paid of [false, true]) {
      const name = `notify-${paid}.pdf`;
      writeFileSync(join(POLICY_DIR, name), "%PDF-1.4");
      const { service, notifications, doc } = setup("ADMIN", { paid, policyFile: null });
      await service.attach("document", 1, { path: join(POLICY_DIR, name), filename: name, originalname: "p.pdf" } as any, { id: 1 } as any, { notify: true });
      expect(doc.policyFile).toBe(name);
      expect(notifications.sendNotification).toHaveBeenCalledTimes(paid ? 1 : 0);
    }
  });
});
