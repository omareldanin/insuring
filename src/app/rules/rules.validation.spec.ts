import { BadRequestException } from "@nestjs/common";
import {
  assertPercent,
  assertPrice,
  assertValidRanges,
  rangeOverlaps,
} from "./rules.validation";
import { RulesService } from "./rules.service";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as BadRequestException).getResponse() as { code: string };
  }
  return undefined;
};

describe("Pricing range checks", () => {
  const saved = [
    { id: 1, from: 0, to: 750000 },
    { id: 2, from: 750001, to: 1500000 },
  ];

  it("accepts a range that continues the last one", () => {
    expect(rangeOverlaps([{ from: 1500001, to: 2500000 }], saved)).toEqual([]);
  });

  it("finds a range that starts inside a saved range", () => {
    expect(rangeOverlaps([{ from: 700000, to: 800000 }], saved)).toEqual([
      { from: 700000, to: 800000, withFrom: 0, withTo: 750000 },
    ]);
  });

  it("finds a range that wraps a saved range (the old form missed this)", () => {
    expect(rangeOverlaps([{ from: 500, to: 2000000 }], saved)).toHaveLength(1);
  });

  it("treats both ends as inclusive", () => {
    expect(rangeOverlaps([{ from: 1500000, to: 1600000 }], saved)).toHaveLength(1);
  });

  it("finds overlaps inside one request", () => {
    expect(
      rangeOverlaps(
        [
          { from: 1500001, to: 2000000 },
          { from: 1900000, to: 2500000 },
        ],
        saved,
      ),
    ).toEqual([{ from: 1900000, to: 2500000, withFrom: 1500001, withTo: 2000000 }]);
  });

  it("compares an edited range with its new values", () => {
    // Widening range 1 into range 2's space overlaps; moving range 2 first does not.
    expect(rangeOverlaps([{ id: 1, from: 0, to: 800000 }], saved)).toHaveLength(1);
    expect(
      rangeOverlaps(
        [
          { id: 2, from: 800001, to: 1500000 },
          { id: 1, from: 0, to: 800000 },
        ],
        saved,
      ),
    ).toEqual([]);
  });

  it("rejects an end before the start, and negative starts", () => {
    expect(code(() => assertValidRanges([{ from: 10, to: 5 }], []))?.code).toBe(
      "RULE_RANGE_INVALID",
    );
    expect(code(() => assertValidRanges([{ from: -1, to: 5 }], []))?.code).toBe(
      "RULE_RANGE_INVALID",
    );
    // A single age is a valid band.
    expect(code(() => assertValidRanges([{ from: 18, to: 18 }], []))).toBeUndefined();
  });

  it("reports overlaps with code RULE_OVERLAP", () => {
    expect(code(() => assertValidRanges([{ from: 5, to: 10 }], saved))?.code).toBe(
      "RULE_OVERLAP",
    );
  });

  it("checks percentages and prices", () => {
    expect(code(() => assertPercent(2.25))).toBeUndefined();
    expect(code(() => assertPercent(0))?.code).toBe("RULE_VALUE_INVALID");
    expect(code(() => assertPercent(101))?.code).toBe("RULE_VALUE_INVALID");
    expect(code(() => assertPrice(1200))).toBeUndefined();
    expect(code(() => assertPrice(12.5))?.code).toBe("RULE_VALUE_INVALID");
  });
});

/* ---------- service rules with a small in-memory database ---------- */

type Row = Record<string, any>;

function fakeDb() {
  const db = {
    carRules: [] as Row[],
    carRuleGroup: [] as Row[],
    healthRules: [] as Row[],
    member: [] as Row[],
    insuranceDocumentCarInfo: [] as Row[],
    users: [{ id: 1, role: "ADMIN", active: true, deleted: false }] as Row[],
  };
  let nextId = 100;

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === "rule") {
        const rule = db.carRules.find((r) => r.id === row.ruleId);
        return !!rule && matches(rule, cond);
      }
      if (cond && typeof cond === "object" && !Array.isArray(cond)) {
        if ("in" in cond) return cond.in.includes(row[key]);
        if ("notIn" in cond) return !cond.notIn.includes(row[key]);
        if ("not" in cond) return row[key] !== cond.not;
        if ("equals" in cond)
          return String(row[key]).toLowerCase() === String(cond.equals).toLowerCase();
      }
      return row[key] === cond;
    });

  const table = (rows: Row[], include?: (row: Row) => Row) => ({
    findMany: async ({ where }: Row = {}) =>
      rows.filter((r) => matches(r, where)).map((r) => (include ? include(r) : r)),
    findUnique: async ({ where }: Row) => rows.find((r) => r.id === where.id) ?? null,
    findFirst: async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null,
    count: async ({ where }: Row = {}) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }: Row) => {
      const row = { id: nextId++, ...data };
      rows.push(row);
      return row;
    },
    createMany: async ({ data }: Row) => {
      for (const d of data) rows.push({ id: nextId++, ...d });
      return { count: data.length };
    },
    update: async ({ where, data }: Row) => {
      const row = rows.find((r) => r.id === where.id)!;
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({ where, data }: Row) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    deleteMany: async ({ where }: Row) => {
      const keep = rows.filter((r) => !matches(r, where));
      const count = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count };
    },
  });

  const names: Record<number, string> = { 1: "Volkswagen" };
  const models: Record<number, string> = { 10: "Golf", 11: "Passat" };
  const client: Row = {
    carRules: table(db.carRules),
    carRuleGroup: table(db.carRuleGroup, (r) => ({
      ...r,
      make: { name: names[r.makeId] },
      model: r.modelId ? { name: models[r.modelId] } : null,
    })),
    healthRules: table(db.healthRules),
    member: table(db.member),
    insuranceDocumentCarInfo: table(db.insuranceDocumentCarInfo),
    user: table(db.users),
  };
  client.$transaction = async (fn: (tx: Row) => unknown) => fn(client);
  return { db, service: new RulesService(client as any) };
}

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return ((e as BadRequestException).getResponse() as { code?: string }).code;
  }
  return undefined;
};

const groupDto = (name: string, years: number[], extra: Row = {}) => ({
  ruleType: "GROUP" as const,
  persitage: 2.25,
  insuranceType: "CAR" as const,
  type: "new" as const,
  planId: 7,
  insuranceCompanyId: 3,
  groups: [{ groupName: name, cars: [{ makeId: 1, modelId: 10, years }] }],
  ...extra,
});

describe("Car pricing service", () => {
  it("saves decimal percentages and several ranges at once", async () => {
    const { db, service } = fakeDb();
    await service.upsertCarRanges({
      rules: [
        { from: 0, to: 750000, persitage: 2, type: "new", planId: 7, insuranceCompanyId: 3 },
        { from: 750001, to: 1500000, persitage: 2.05416, type: "new", planId: 7, insuranceCompanyId: 3 },
        // Same values for used cars: another segment, no overlap.
        { from: 0, to: 750000, persitage: 3, type: "used", planId: 7, insuranceCompanyId: 3 },
      ],
    } as any);
    expect(db.carRules.map((r) => r.persitage)).toEqual([2, 2.05416, 3]);
  });

  it("rejects an overlapping car range and saves nothing new", async () => {
    const { db, service } = fakeDb();
    db.carRules.push({ id: 1, ruleType: "RANGE", from: 0, to: 750000, type: "new", planId: 7, insuranceCompanyId: 3 });
    expect(
      await errorCode(
        service.upsertCarRanges({
          rules: [{ from: 500000, to: 900000, persitage: 2, type: "new", planId: 7, insuranceCompanyId: 3 }],
        } as any),
      ),
    ).toBe("RULE_OVERLAP");
    expect(db.carRules).toHaveLength(1);
  });

  it("does not put the same car and year in two groups", async () => {
    const { db, service } = fakeDb();
    await service.upsertCarRule(groupDto("Group 1", [2019, 2020]) as any);
    expect(
      await errorCode(service.upsertCarRule(groupDto("Group 2", [2020, 2021]) as any)),
    ).toBe("GROUP_CAR_CONFLICT");
    expect(
      await errorCode(service.upsertCarRule(groupDto("group 1", [2022]) as any)),
    ).toBe("GROUP_NAME_TAKEN");
    // Used cars are a separate list.
    await service.upsertCarRule(groupDto("Group 1", [2020], { type: "used" }) as any);
    expect(db.carRuleGroup).toHaveLength(3);
  });

  it("adds only the new years when cars are appended to a group", async () => {
    const { db, service } = fakeDb();
    const { ruleId } = await service.upsertCarRule(groupDto("Group 1", [2019]) as any);
    const res = await service.upsertCarRule(
      groupDto("Group 1", [2019, 2020], { id: ruleId }) as any,
    );
    expect(res.added).toBe(1);
    expect(db.carRuleGroup.map((g) => g.year).sort()).toEqual([2019, 2020]);
  });

  it("renames a group and changes its percentage", async () => {
    const { db, service } = fakeDb();
    const { ruleId } = await service.upsertCarRule(groupDto("Group 1", [2019]) as any);
    await service.updateCarGroup(ruleId, { groupName: "Premium", persitage: 1.75 });
    expect(db.carRuleGroup[0].groupName).toBe("Premium");
    expect(db.carRules[0].persitage).toBe(1.75);
  });

  it("keeps at least one car in a group", async () => {
    const { db, service } = fakeDb();
    await service.upsertCarRule(groupDto("Group 1", [2019, 2020]) as any);
    const [first, second] = db.carRuleGroup.map((g) => g.id);
    await service.deleteCarRulesGroupItem({ ids: [first] });
    expect(await errorCode(service.deleteCarRulesGroupItem({ ids: [second] }))).toBe(
      "GROUP_EMPTY",
    );
  });

  it("blocks deleting a price that issued policies use", async () => {
    const { db, service } = fakeDb();
    db.carRules.push({ id: 1, ruleType: "RANGE", from: 0, to: 10, type: "new" });
    db.insuranceDocumentCarInfo.push({ id: 1, ruleId: 1 });
    expect(await errorCode(service.deleteCarRules({ ids: [1] }))).toBe("RULE_IN_USE");
    expect(db.carRules).toHaveLength(1);
  });

  it("lets only active admins change prices", async () => {
    const { db, service } = fakeDb();
    db.users.push({ id: 2, role: "PARTNER", active: true, deleted: false });
    await expect(service.assertAdmin({ id: 1 })).resolves.toBeUndefined();
    expect(await errorCode(service.assertAdmin({ id: 2 }))).toBe("FORBIDDEN");
  });
});

describe("Health pricing service", () => {
  it("checks overlaps per gender", async () => {
    const { db, service } = fakeDb();
    const rule = (from: number, to: number, gender: "male" | "female") => ({
      from,
      to,
      gender,
      price: 1200,
      insuranceType: "HEALTH" as const,
      planId: 7,
      insuranceCompanyId: 3,
    });
    await service.upsertHealthRules({ rules: [rule(0, 17, "male"), rule(0, 17, "female")] } as any);
    expect(
      await errorCode(service.upsertHealthRules({ rules: [rule(10, 30, "male")] } as any)),
    ).toBe("RULE_OVERLAP");
    expect(db.healthRules).toHaveLength(2);
  });
});
