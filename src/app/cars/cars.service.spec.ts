import { HttpException } from "@nestjs/common";
import { CarsService } from "./cars.service";

type Row = Record<string, any>;

/** Tiny in-memory catalogue: makes, models, years, pricing-group rows. */
function db() {
  const t = {
    carMake: [] as Row[],
    carModel: [] as Row[],
    carYear: [] as Row[],
    carRuleGroup: [] as Row[],
    docs: [] as Row[],
  };
  let id = 1;
  const match = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === "NOT") return !match(row, v);
      if (v && typeof v === "object" && "in" in v) return v.in.includes(row[k]);
      return row[k] === v;
    });
  const table = (rows: Row[], include?: (r: Row) => Row) => ({
    findUnique: async ({ where }: Row) => {
      const r = rows.find((x) => match(x, where));
      return r ? (include ? include(r) : r) : null;
    },
    findFirst: async ({ where }: Row) => rows.find((x) => match(x, where)) ?? null,
    findMany: async ({ where }: Row) => rows.filter((x) => match(x, where)),
    count: async ({ where }: Row = {}) => rows.filter((x) => match(x, where)).length,
    create: async ({ data }: Row) => {
      const r = { id: id++, ...data };
      rows.push(r);
      return r;
    },
    createMany: async ({ data }: Row) => {
      data.forEach((d: Row) => rows.push({ id: id++, ...d }));
      return { count: data.length };
    },
    update: async ({ where, data }: Row) => {
      const r = rows.find((x) => x.id === where.id)!;
      Object.assign(r, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)));
      return r;
    },
    upsert: async ({ where, update, create }: Row) => {
      const r = rows.find((x) => match(x, where.year_modelId ?? where));
      if (r) return Object.assign(r, update);
      const n = { id: id++, ...create };
      rows.push(n);
      return n;
    },
    delete: async ({ where }: Row) => {
      rows.splice(rows.findIndex((x) => x.id === where.id), 1);
    },
  });
  const withModel = (y: Row) => {
    const model = t.carModel.find((m) => m.id === y.modelId)!;
    return {
      ...y,
      model: { ...model, make: t.carMake.find((m) => m.id === model.makeId) },
      _count: { insuranceDocumentCarInfos: t.docs.filter((d) => d.carYearId === y.id).length },
    };
  };
  const prisma: Row = {
    carMake: table(t.carMake),
    carModel: table(t.carModel),
    carYear: table(t.carYear, withModel),
    carRuleGroup: table(t.carRuleGroup),
  };
  prisma.$transaction = async (fn: (tx: Row) => unknown) => fn(prisma);
  return { t, service: new CarsService(prisma as any) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const r = (e as HttpException).getResponse() as Row;
    return r.code ?? r.message;
  }
  return "ok";
};

describe("Car list", () => {
  it("adds several years of a new model at once and skips years that exist", async () => {
    const { t, service } = db();
    await service.createCarFull({ make: "Volkswagen", model: "Golf", year: 2018, minimumPrice: 0 });
    const res = await service.createCarYears({
      make: " volkswagen ",
      model: "GOLF",
      years: [
        { year: 2018, minimumPrice: 500000 },
        { year: 2019, minimumPrice: 650000 },
        { year: 2020 },
      ],
    });
    expect(res.created).toEqual([2019, 2020]);
    expect(res.skipped).toEqual([2018]);
    expect(t.carMake).toHaveLength(1);
    expect(t.carModel).toHaveLength(1);
    expect(t.carYear.find((y) => y.year === 2020)!.minimumPrice).toBe(0);
  });

  it("does not leave an empty make behind when the year already exists", async () => {
    const { t, service } = db();
    await service.createCarFull({ make: "Kia", model: "Rio", year: 2020, minimumPrice: 0 });
    expect(await code(service.createCarFull({ make: "kia", model: "rio", year: 2020, minimumPrice: 0 }))).toBe(
      "CAR_EXISTS",
    );
    expect(t.carMake).toHaveLength(1);
  });

  it("saves a price of 0 when editing (the old rule demanded at least 1900)", async () => {
    const { t, service } = db();
    const car = await service.createCarFull({ make: "Kia", model: "Rio", year: 2020, minimumPrice: 300000 });
    await service.updateFull(car.id, { minimumPrice: 0 });
    expect(t.carYear[0].minimumPrice).toBe(0);
  });

  it("refuses to delete a car that issued policies use", async () => {
    const { t, service } = db();
    const car = await service.createCarFull({ make: "Kia", model: "Rio", year: 2020, minimumPrice: 0 });
    t.docs.push({ carYearId: car.id });
    expect(await code(service.deleteFull(car.id))).toBe("CAR_IN_USE");
    expect(t.carYear).toHaveLength(1);
  });

  it("removes the empty model and make after the last year, but keeps ones a pricing group names", async () => {
    const { t, service } = db();
    const a = await service.createCarFull({ make: "Kia", model: "Rio", year: 2020, minimumPrice: 0 });
    await service.deleteFull(a.id);
    expect(t.carModel).toHaveLength(0);
    expect(t.carMake).toHaveLength(0);

    const b = await service.createCarFull({ make: "Kia", model: "Rio", year: 2020, minimumPrice: 0 });
    t.carRuleGroup.push({ makeId: t.carMake[0].id, modelId: t.carModel[0].id, year: 2020 });
    await service.deleteFull(b.id);
    expect(t.carModel).toHaveLength(1);
    expect(t.carMake).toHaveLength(1);
  });

  it("moves one year to another model and cleans up the old one", async () => {
    const { t, service } = db();
    const car = await service.createCarFull({ make: "VW", model: "CrossFax", year: 2019, minimumPrice: 0 });
    await service.updateFull(car.id, { model: "CrossFox" });
    expect(t.carModel.map((m) => m.name)).toEqual(["CrossFox"]);
  });

  it("renames a model for all its years, and refuses a name another model has", async () => {
    const { t, service } = db();
    const a = await service.createCarFull({ make: "VW", model: "CrossFax", year: 2019, minimumPrice: 0 });
    await service.createCarFull({ make: "VW", model: "Golf", year: 2019, minimumPrice: 0 });
    await service.renameModel(a.modelId, "CrossFox");
    expect(t.carModel[0]).toMatchObject({ name: "CrossFox", normalizedName: "crossfox" });
    expect(await code(service.renameModel(a.modelId, "golf"))).toBe("CAR_NAME_TAKEN");
  });

  it("rejects years outside the sensible range", async () => {
    const { service } = db();
    const far = new Date().getFullYear() + 5;
    expect(await code(service.createCarFull({ make: "A", model: "B", year: far, minimumPrice: 0 }))).toBe(
      "CAR_YEAR_INVALID",
    );
  });

  it("reads CSV files saved by Excel (with a byte-order mark) and reports bad rows", async () => {
    const { t, service } = db();
    const csv = "\ufeffbrand,carmodel,year,price\nKia,Rio,2020,300000\nKia,Rio,1800,0\nKia,Rio,2020,1\n";
    const res = await service.bulkUpload({ originalname: "cars.CSV", buffer: Buffer.from(csv) } as any);
    expect(res).toMatchObject({ totalRows: 3, insertedOrUpdated: 1, failed: 2 });
    expect(res.errors.map((e) => e.row)).toEqual([3, 4]);
    expect(t.carYear).toHaveLength(1);
    expect(res.errors[1].reason).toBe("Duplicate row in file");
  });
});
