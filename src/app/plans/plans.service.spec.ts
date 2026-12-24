import { HttpException } from "@nestjs/common";
import { PlansService } from "./plans.service";
import { assertActiveAdmin } from "src/middlewares/assert-admin";

type Row = Record<string, any>;
const counts = (c: Partial<Record<string, number>> = {}) => ({
  companyPlan: 0,
  carRules: 0,
  healthRules: 0,
  lifeRules: 0,
  insuranceDocuments: 0,
  ...c,
});

function setup(plans: Row[]) {
  const prisma: Row = {
    insurancePlan: {
      findUnique: jest.fn(async ({ where }) => plans.find((p) => p.id === where.id) ?? null),
      findFirst: jest.fn(async ({ where }) =>
        plans.find(
          (p) =>
            p.name.toLowerCase() === where.name.equals.toLowerCase() &&
            p.insuranceType === where.insuranceType &&
            p.id !== where.NOT?.id,
        ) ?? null,
      ),
      findMany: jest.fn(async () => plans),
      create: jest.fn(async ({ data }) => ({ id: 99, ...data })),
      update: jest.fn(async ({ data }) => data),
      delete: jest.fn(),
    },
  };
  return { prisma, service: new PlansService(prisma as any) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return ((e as HttpException).getResponse() as Row).code ?? (e as Error).message;
  }
  return "ok";
};

const plan = (id: number, extra: Row = {}) => ({
  id,
  name: `Plan ${id}`,
  insuranceType: "CAR",
  forHealthGroups: false,
  description: ["a"],
  arDescription: ["أ"],
  _count: counts(),
  ...extra,
});

describe("Insurance plans", () => {
  it("refuses to delete a plan with policies (the database would delete them too)", async () => {
    const { service, prisma } = setup([plan(1, { _count: counts({ insuranceDocuments: 3 }) })]);
    expect(await code(service.remove(1))).toBe("PLAN_IN_USE");
    expect(prisma.insurancePlan.delete).not.toHaveBeenCalled();
  });

  it("deletes a plan nobody used", async () => {
    const { service, prisma } = setup([plan(1, { _count: counts({ companyPlan: 2, carRules: 4 }) })]);
    expect(await code(service.remove(1))).toBe("ok");
    expect(prisma.insurancePlan.delete).toHaveBeenCalled();
  });

  it("rejects a duplicate name in the same insurance type, ignoring case", async () => {
    const { service } = setup([plan(1, { name: "Prestige Guard" })]);
    const dto = {
      name: "prestige guard",
      arName: "x",
      insuranceType: "CAR",
      recommend: false,
      forHealthGroups: false,
    } as any;
    expect(await code(service.create(dto))).toBe("PLAN_NAME_TAKEN");
    expect(await code(service.create({ ...dto, insuranceType: "LIFE" }))).toBe("ok");
  });

  it("only lets health plans be group plans", async () => {
    const { service, prisma } = setup([]);
    await service.create({ name: "A", arName: "أ", insuranceType: "CAR", recommend: false, forHealthGroups: true } as any);
    expect(prisma.insurancePlan.create.mock.calls[0][0].data.forHealthGroups).toBe(false);
  });

  it("needs every feature in both languages", async () => {
    const { service } = setup([plan(1)]);
    expect(await code(service.update(1, { description: ["a", "b"], arDescription: ["أ"] } as any))).toBe(
      "PLAN_FEATURES_MISMATCH",
    );
    expect(await code(service.update(1, { description: ["a"], arDescription: [""] } as any))).toBe(
      "PLAN_FEATURES_MISMATCH",
    );
    expect(await code(service.update(1, { description: ["b"], arDescription: ["ب"] } as any))).toBe("ok");
  });

  it("locks the insurance type once the plan has prices", async () => {
    const { service } = setup([plan(1, { _count: counts({ carRules: 1 }) }), plan(2)]);
    expect(await code(service.update(1, { insuranceType: "HEALTH" } as any))).toBe("PLAN_TYPE_LOCKED");
    expect(await code(service.update(2, { insuranceType: "HEALTH" } as any))).toBe("ok");
  });

  it("allows renaming a plan to a different case of its own name", async () => {
    const { service } = setup([plan(1, { name: "Nova guard" })]);
    expect(await code(service.update(1, { name: "Nova Guard" } as any))).toBe("ok");
  });
});

describe("Admin check", () => {
  const prisma = (user: Row | null) => ({ user: { findUnique: jest.fn(async () => user) } }) as any;

  it("accepts an active admin and refuses everyone else", async () => {
    await expect(assertActiveAdmin(prisma({ role: "ADMIN", active: true, deleted: false }), { id: 1 })).resolves.toBeUndefined();
    expect(await code(assertActiveAdmin(prisma({ role: "PARTNER", active: true, deleted: false }), { id: 1 }))).toBe("FORBIDDEN");
    await expect(assertActiveAdmin(prisma({ role: "ADMIN", active: false, deleted: false }), { id: 1 })).rejects.toThrow("Unauthorized");
    await expect(assertActiveAdmin(prisma(null), undefined)).rejects.toThrow("Unauthorized");
  });
});
