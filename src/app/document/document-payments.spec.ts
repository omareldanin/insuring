// Do not initialize live messaging integrations in unit tests.
jest.mock("../notification/notification.service", () => ({
  NotificationService: class {},
}));
jest.mock("../email/email.service", () => ({ EmailService: class {} }));
jest.mock("../lib/confirm_doc", () => ({
  confirmDoc: jest.fn(),
  confirmRefund: jest.fn(),
}));
import { DocumentService } from "./document.service";
import {
  updateDocument,
  ConfirmRenewalDto,
  UpdateRenewDto,
} from "./document.dto";
import { UpdateDocumentDto } from "./update-document.dto";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";

describe("Document payment mutation boundaries", () => {
  const actor = { id: 1 } as any;
  function setup() {
    const prisma = {
      insuranceDocument: {
        findUnique: jest.fn(async () => ({ id: 1, insuranceType: "CAR" })),
        update: jest.fn(async ({ data }) => ({ id: 1, ...data })),
      },
      insuranceDocumentCarInfo: { update: jest.fn(async () => ({})) },
      insuranceDocumentRenew: { update: jest.fn(async ({ data }) => data) },
    };
    const payments = {
      editUnapprovedDocument: jest.fn(async (_id, _actor, callback) =>
        callback(prisma),
      ),
      targetForRenewal: jest.fn(async () => ({ documentId: 1 })),
      assertDocumentAccess: jest.fn(async () => ({})),
    };
    const service = new DocumentService(
      prisma as any,
      {} as any,
      {} as any,
      payments as any,
    );
    return { service, prisma, payments };
  }
  it("does not mark a document paid when receipt evidence is uploaded", async () => {
    const { service, prisma, payments } = setup();
    await service.updateCarDocument(
      1,
      { paidKey: "receipt", paidImage: "receipt.jpg" } as any,
      actor,
    );
    expect(payments.editUnapprovedDocument).toHaveBeenCalledWith(
      1,
      actor,
      expect.any(Function),
    );
    expect(prisma.insuranceDocument.update.mock.calls[0][0].data).toEqual({
      paidKey: "receipt",
      paidImage: "receipt.jpg",
    });
  });
  it("does not allow generic updates to write paid or confirmed, even without DTO stripping", async () => {
    const { service, prisma } = setup();
    await service.updateDocumentInfo(
      1,
      { paid: true, confirmed: true, paidKey: "receipt" } as any,
      actor,
    );
    expect(prisma.insuranceDocument.update.mock.calls[0][0].data).toEqual({
      paidKey: "receipt",
    });
    await service.updateRenew(
      1,
      { paid: true, confirmed: true, paidKey: "receipt" } as any,
      actor,
    );
    expect(prisma.insuranceDocumentRenew.update.mock.calls[0][0].data).toEqual({
      paidKey: "receipt",
      paidImage: undefined,
    });
  });
  it("removes payment and approval flags from ordinary update DTOs", async () => {
    for (const Class of [UpdateDocumentDto, UpdateRenewDto]) {
      const dto = plainToInstance(Class, {
        paid: true,
        confirmed: true,
        paidKey: "evidence",
      });
      expect(await validate(dto, { whitelist: true })).toEqual([]);
      expect(dto).not.toHaveProperty("paid");
      expect(dto).not.toHaveProperty("confirmed");
    }
  });
  it("requires an approved amount and dates for both document and renewal approval", async () => {
    for (const Class of [updateDocument, ConfirmRenewalDto]) {
      const dto = plainToInstance(Class, {
        documentNumber: "INS-1",
        startDate: "2026-11-01",
        endDate: "2027-11-01",
      });
      expect(
        (await validate(dto)).some((error) => error.property === "value"),
      ).toBe(true);
    }
  });
});
