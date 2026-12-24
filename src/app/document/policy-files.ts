import { BadRequestException, UseInterceptors, applyDecorators } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { mkdirSync } from "fs";
import { open, unlink } from "fs/promises";
import { basename, join } from "path";
import { diskStorage } from "multer";

/** Not under ./uploads: that folder is public. These files are only served through signed links. */
export const POLICY_DIR = join(process.cwd(), "private-uploads", "policies");
export const POLICY_MAX_BYTES = 10 * 1024 * 1024;
export const POLICY_LINK_TTL_MS = 10 * 60 * 1000;

export type PolicyKind = "document" | "renewal";

/** Accepts one optional PDF in the "policyFile" field (multipart); JSON requests pass through. */
export function PolicyFileInterceptor() {
  return applyDecorators(
    UseInterceptors(
      FileInterceptor("policyFile", {
        storage: diskStorage({
          destination: (_req, _file, cb) => {
            mkdirSync(POLICY_DIR, { recursive: true });
            cb(null, POLICY_DIR);
          },
          filename: (_req, _file, cb) => cb(null, `${randomUUID()}.pdf`),
        }),
        limits: { fileSize: POLICY_MAX_BYTES, files: 1 },
        fileFilter: (_req, file, cb) =>
          file.mimetype === "application/pdf" || /\.pdf$/i.test(file.originalname)
            ? cb(null, true)
            : cb(
                new BadRequestException({
                  message: "The policy file must be a PDF",
                  code: "POLICY_FILE_NOT_PDF",
                }),
                false,
              ),
      }),
    ),
  );
}

/** Deletes a stored policy file; only names inside POLICY_DIR are touched. */
export async function removePolicyFile(stored?: string | null) {
  if (!stored) return;
  await unlink(join(POLICY_DIR, basename(stored))).catch(() => undefined);
}

/** The extension and MIME type can lie: check the PDF signature, and drop the file if it is not one. */
export async function assertPdf(file: Express.Multer.File) {
  const handle = await open(file.path, "r");
  const head = Buffer.alloc(5);
  try {
    await handle.read(head, 0, 5, 0);
  } finally {
    await handle.close();
  }
  if (head.toString("latin1") !== "%PDF-") {
    await removePolicyFile(file.filename);
    throw new BadRequestException({
      message: "The policy file must be a PDF",
      code: "POLICY_FILE_NOT_PDF",
    });
  }
}

/** Multer reads names as latin1; Arabic names need UTF-8. Keeps a short, safe name ending in .pdf. */
export function displayName(original: string) {
  let name = original;
  try {
    name = Buffer.from(original, "latin1").toString("utf8");
  } catch {
    /* keep the original */
  }
  name = name.replace(/[\\/\r\n"]+/g, " ").trim().slice(-120) || "policy.pdf";
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

/* ---------- signed, short-lived download links ---------- */

const key = (secret: string) =>
  createHmac("sha256", secret).update("insurify:policy-file-links:v1").digest();

const b64 = (b: Buffer) => b.toString("base64url");

export function signPolicyLink(
  secret: string,
  kind: PolicyKind,
  id: number,
  now = Date.now(),
) {
  const exp = now + POLICY_LINK_TTL_MS;
  const payload = b64(Buffer.from(JSON.stringify({ k: kind, i: id, e: exp })));
  const sig = b64(createHmac("sha256", key(secret)).update(payload).digest());
  return { token: `${payload}.${sig}`, expiresAt: new Date(exp) };
}

export function verifyPolicyLink(secret: string, token: string, now = Date.now()) {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", key(secret)).update(payload).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if ((data.k !== "document" && data.k !== "renewal") || !Number.isSafeInteger(data.i))
      return null;
    if (typeof data.e !== "number" || data.e < now) return null;
    return { kind: data.k as PolicyKind, id: data.i as number };
  } catch {
    return null;
  }
}
