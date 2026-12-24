import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "src/prisma/prisma.service";
import {
  CreateCarFullDto,
  CreateCarMakeDto,
  CreateCarModelDto,
  CreateCarYearDto,
  CreateCarYearsDto,
  GetCarsDto,
  MIN_YEAR,
  maxYear,
  UpdateCarFullDto,
} from "./car.dto";
import { Prisma } from "@prisma/client";
import * as XLSX from "xlsx";
import { parse } from "csv-parse/sync";

type Tx = Prisma.TransactionClient;

const carInclude = {
  model: { include: { make: true } },
  _count: { select: { insuranceDocumentCarInfos: true } },
} satisfies Prisma.CarYearInclude;

@Injectable()
export class CarsService {
  constructor(private prisma: PrismaService) {}

  normalizeName(value: string) {
    return value.trim().replace(/\s+/g, " ").toLowerCase();
  }

  private static assertYear(year: number) {
    if (!Number.isInteger(year) || year < MIN_YEAR || year > maxYear())
      throw new BadRequestException({
        message: `Year must be between ${MIN_YEAR} and ${maxYear()}`,
        code: "CAR_YEAR_INVALID",
      });
  }

  /** Existing make and model by name (any case), created when missing. */
  private async makeAndModel(tx: Tx, makeName: string, modelName: string) {
    const makeKey = this.normalizeName(makeName);
    const make =
      (await tx.carMake.findUnique({ where: { normalizedName: makeKey } })) ??
      (await tx.carMake.create({
        data: { name: makeName.trim(), normalizedName: makeKey },
      }));
    const modelKey = this.normalizeName(modelName);
    const model =
      (await tx.carModel.findFirst({
        where: { normalizedName: modelKey, makeId: make.id },
      })) ??
      (await tx.carModel.create({
        data: { name: modelName.trim(), normalizedName: modelKey, makeId: make.id },
      }));
    return { make, model };
  }

  /** Removes a model (and then its make) left without years, unless pricing groups name it. */
  private async dropIfEmpty(tx: Tx, modelId: number, makeId: number) {
    const [years, modelGroups] = await Promise.all([
      tx.carYear.count({ where: { modelId } }),
      tx.carRuleGroup.count({ where: { modelId } }),
    ]);
    if (years || modelGroups) return;
    await tx.carModel.delete({ where: { id: modelId } });
    const [models, makeGroups] = await Promise.all([
      tx.carModel.count({ where: { makeId } }),
      tx.carRuleGroup.count({ where: { makeId } }),
    ]);
    if (!models && !makeGroups) await tx.carMake.delete({ where: { id: makeId } });
  }

  // ---------------- Make ----------------
  async createMake(dto: CreateCarMakeDto) {
    const normalized = this.normalizeName(dto.name);

    const exists = await this.prisma.carMake.findUnique({
      where: { normalizedName: normalized },
    });

    if (exists) {
      throw new BadRequestException("Car make already exists");
    }

    return this.prisma.carMake.create({
      data: {
        name: dto.name.trim(),
        normalizedName: normalized,
      },
    });
  }

  // ---------------- Model ----------------
  async createModel(dto: CreateCarModelDto) {
    const make = await this.prisma.carMake.findUnique({
      where: { id: dto.makeId },
    });

    if (!make) throw new NotFoundException("Car make not found");

    const normalized = this.normalizeName(dto.name);

    const exists = await this.prisma.carModel.findFirst({
      where: {
        normalizedName: normalized,
        makeId: dto.makeId,
      },
    });

    if (exists) {
      throw new BadRequestException("Car model already exists for this make");
    }

    return this.prisma.carModel.create({
      data: {
        name: dto.name.trim(),
        normalizedName: normalized,
        makeId: dto.makeId,
      },
    });
  }

  // ---------------- Year ----------------
  async createYear(dto: CreateCarYearDto) {
    CarsService.assertYear(dto.year);
    const model = await this.prisma.carModel.findUnique({
      where: { id: dto.modelId },
    });

    if (!model) {
      throw new NotFoundException("Car model not found");
    }

    const exists = await this.prisma.carYear.findFirst({
      where: {
        year: dto.year,
        modelId: dto.modelId,
      },
    });

    if (exists) {
      throw new BadRequestException("Car year already exists for this model");
    }

    return this.prisma.carYear.create({
      data: {
        year: dto.year,
        modelId: dto.modelId,
        minimumPrice: dto.minimumPrice,
      },
    });
  }

  // ---------------- Full Create ----------------
  async createCarFull(dto: CreateCarFullDto) {
    CarsService.assertYear(dto.year);
    // One transaction: a duplicate year no longer leaves a new, empty make or model behind.
    return this.prisma.$transaction(async (tx) => {
      const { model } = await this.makeAndModel(tx, dto.make, dto.model);
      const yearExists = await tx.carYear.findFirst({
        where: { year: dto.year, modelId: model.id },
      });
      if (yearExists) {
        throw new BadRequestException({
          message: "Car with same make, model and year already exists",
          code: "CAR_EXISTS",
          id: yearExists.id,
        });
      }
      return tx.carYear.create({
        data: { year: dto.year, modelId: model.id, minimumPrice: dto.minimumPrice },
      });
    });
  }

  /** Several years of one model; years that already exist are skipped and reported. */
  async createCarYears(dto: CreateCarYearsDto) {
    const years = new Map<number, number>();
    for (const y of dto.years) {
      CarsService.assertYear(y.year);
      years.set(y.year, y.minimumPrice ?? 0);
    }
    return this.prisma.$transaction(async (tx) => {
      const { make, model } = await this.makeAndModel(tx, dto.make, dto.model);
      const existing = await tx.carYear.findMany({
        where: { modelId: model.id, year: { in: [...years.keys()] } },
        select: { year: true },
      });
      const skipped = existing.map((e) => e.year).sort((a, b) => a - b);
      const create = [...years].filter(([y]) => !skipped.includes(y));
      if (create.length)
        await tx.carYear.createMany({
          data: create.map(([year, minimumPrice]) => ({
            year,
            minimumPrice,
            modelId: model.id,
          })),
        });
      return {
        make: { id: make.id, name: make.name },
        model: { id: model.id, name: model.name },
        created: create.map(([y]) => y).sort((a, b) => a - b),
        skipped,
      };
    });
  }

  // ---------------- Rename ----------------
  /** Fixes a make's name everywhere (every model and year under it). */
  async renameMake(id: number, name: string) {
    const make = await this.prisma.carMake.findUnique({ where: { id } });
    if (!make) throw new NotFoundException("Car make not found");
    const normalizedName = this.normalizeName(name);
    const clash = await this.prisma.carMake.findFirst({
      where: { normalizedName, NOT: { id } },
      select: { id: true },
    });
    if (clash)
      throw new BadRequestException({
        message: "Another make already has this name",
        code: "CAR_NAME_TAKEN",
      });
    return this.prisma.carMake.update({
      where: { id },
      data: { name: name.trim(), normalizedName },
    });
  }

  /** Fixes a model's name for all its years. */
  async renameModel(id: number, name: string) {
    const model = await this.prisma.carModel.findUnique({ where: { id } });
    if (!model) throw new NotFoundException("Car model not found");
    const normalizedName = this.normalizeName(name);
    const clash = await this.prisma.carModel.findFirst({
      where: { normalizedName, makeId: model.makeId, NOT: { id } },
      select: { id: true },
    });
    if (clash)
      throw new BadRequestException({
        message: "Another model of this make already has this name",
        code: "CAR_NAME_TAKEN",
      });
    return this.prisma.carModel.update({
      where: { id },
      data: { name: name.trim(), normalizedName },
    });
  }

  // ---------------- Get Cars ----------------
  async getCars(query: GetCarsDto) {
    const { make, model, year, page = 1, size = 10 } = query;
    const search = query.search?.trim();

    const where: Prisma.CarYearWhereInput = {
      ...(year && { year }),
      ...(query.priced === false && { OR: [{ minimumPrice: 0 }, { minimumPrice: null }] }),
      ...(query.priced === true && { minimumPrice: { gt: 0 } }),
      model: {
        ...(model && {
          id: +model,
        }),
        ...(make && {
          make: {
            id: +make,
          },
        }),
      },
      ...(search && {
        AND: [
          {
            OR: [
              { model: { name: { contains: search, mode: "insensitive" } } },
              { model: { make: { name: { contains: search, mode: "insensitive" } } } },
              ...(/^\d{4}$/.test(search) ? [{ year: Number(search) }] : []),
            ],
          },
        ],
      }),
    };

    const [data, total, makes, models, years, unpriced] = await Promise.all([
      this.prisma.carYear.findMany({
        where,
        include: carInclude,
        skip: (page - 1) * size,
        take: size,
        orderBy: [
          { model: { make: { name: "asc" } } },
          { model: { name: "asc" } },
          { year: "desc" },
        ],
      }),
      this.prisma.carYear.count({ where }),
      this.prisma.carMake.count(),
      this.prisma.carModel.count(),
      this.prisma.carYear.count(),
      this.prisma.carYear.count({
        where: { OR: [{ minimumPrice: 0 }, { minimumPrice: null }] },
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        size,
        pages: Math.ceil(total / size),
      },
      /** Whole catalogue, regardless of filters. */
      summary: { makes, models, years, unpriced },
    };
  }

  async bulkUpload(file: Express.Multer.File) {
    let rows: {
      brand: string;
      carmodel: string;
      year: number;
      price: number;
    }[] = [];

    // ---------- Parse ----------
    if (!file) throw new BadRequestException("Choose a CSV or Excel file");
    if (file.originalname.toLowerCase().endsWith(".csv")) {
      // bom: CSV files saved from Excel start with a byte-order mark that hides the first header.
      rows = parse(file.buffer, { columns: true, skip_empty_lines: true, bom: true, trim: true });
    } else if (file.originalname.toLowerCase().endsWith(".xlsx")) {
      const workbook = XLSX.read(file.buffer);
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(sheet);
    } else {
      throw new BadRequestException("Unsupported file type");
    }
    if (rows.length > 5000)
      throw new BadRequestException("A file can have at most 5000 rows");

    const errors: {
      row: number;
      reason: string;
      data: any;
    }[] = [];

    const seen = new Set<string>(); // 🔥 detect duplicates in file

    let success = 0;

    for (let i = 0; i < rows.length; i++) {
      const rowNumber = i + 2; // Excel row (header = row 1)
      const row = rows[i];

      try {
        const makeName = row.brand?.toString().trim().replace(/\s+/g, " ");
        const modelName = row.carmodel?.toString().trim().replace(/\s+/g, " ");
        const year = Number(row.year);
        const price = Number(String(row.price ?? 0).replace(/,/g, "")) || 0;

        if (!makeName || !modelName || !year) {
          throw new Error("Missing required fields");
        }
        if (!Number.isInteger(year) || year < MIN_YEAR || year > maxYear())
          throw new Error(`Year must be between ${MIN_YEAR} and ${maxYear()}`);
        if (!Number.isInteger(price) || price < 0)
          throw new Error("Price must be a whole number, 0 or more");
        if (makeName.length > 80 || modelName.length > 80)
          throw new Error("Make or model name is too long");

        const makeKey = this.normalizeName(makeName);
        const modelKey = this.normalizeName(modelName);

        const dedupeKey = `${makeKey}|${modelKey}|${year}`;

        // 🔒 Duplicate inside file
        if (seen.has(dedupeKey)) {
          throw new Error("Duplicate row in file");
        }

        seen.add(dedupeKey);

        // ---------- Make ----------
        const make = await this.prisma.carMake.upsert({
          where: { normalizedName: makeKey },
          update: { name: makeName },
          create: {
            name: makeName,
            normalizedName: makeKey,
          },
        });

        // ---------- Model ----------
        const model =
          (await this.prisma.carModel.findFirst({
            where: {
              normalizedName: modelKey,
              makeId: make.id,
            },
          })) ??
          (await this.prisma.carModel.create({
            data: {
              name: modelName,
              normalizedName: modelKey,
              makeId: make.id,
            },
          }));

        // ---------- Year ----------
        await this.prisma.carYear.upsert({
          where: {
            year_modelId: {
              year,
              modelId: model.id,
            },
          },
          update: {
            minimumPrice: price,
          },
          create: {
            year,
            modelId: model.id,
            minimumPrice: price,
          },
        });

        success++;
      } catch (err: any) {
        errors.push({
          row: rowNumber,
          reason: err.message || "Unknown error",
          data: row,
        });
      }
    }

    return {
      totalRows: rows.length,
      insertedOrUpdated: success,
      failed: errors.length,
      errors,
    };
  }

  async getAllMakes() {
    return this.prisma.carMake.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
      },
    });
  }

  async getModelsByMake(makeId: number) {
    const make = await this.prisma.carMake.findUnique({
      where: { id: makeId },
    });

    if (!make) {
      throw new NotFoundException("Car make not found");
    }

    return this.prisma.carModel.findMany({
      where: { makeId },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
      },
    });
  }

  async getYearsByModel(modelId: number) {
    const model = await this.prisma.carModel.findUnique({
      where: { id: modelId },
    });

    if (!model) {
      throw new NotFoundException("Car model not found");
    }

    return this.prisma.carYear.findMany({
      where: { modelId },
      orderBy: { year: "desc" },
      select: {
        id: true,
        year: true,
        minimumPrice: true,
      },
    });
  }

  async getOne(id: number) {
    const car = await this.prisma.carYear.findUnique({
      where: { id },
      include: carInclude,
    });

    if (!car) {
      throw new NotFoundException("Car not found");
    }

    return car;
  }

  /**
   * Changes one year: its suggested price, its year, or the make/model it belongs to.
   * Typing another make or model moves this year there (created if new);
   * to fix a name for every year use renameMake / renameModel.
   */
  async updateFull(id: number, dto: UpdateCarFullDto) {
    if (dto.year !== undefined) CarsService.assertYear(dto.year);

    return this.prisma.$transaction(async (tx) => {
      const car = await tx.carYear.findUnique({
        where: { id },
        include: { model: { include: { make: true } } },
      });
      if (!car) {
        throw new NotFoundException("Car not found");
      }

      let modelId = car.modelId;
      if (dto.make || dto.model) {
        const { model } = await this.makeAndModel(
          tx,
          dto.make ?? car.model.make.name,
          dto.model ?? car.model.name,
        );
        modelId = model.id;
      }

      const newYear = dto.year ?? car.year;
      const duplicate = await tx.carYear.findFirst({
        where: { year: newYear, modelId, NOT: { id } },
        select: { id: true },
      });
      if (duplicate) {
        throw new BadRequestException({
          message: "Another car already exists with same make, model and year",
          code: "CAR_EXISTS",
          id: duplicate.id,
        });
      }

      const updated = await tx.carYear.update({
        where: { id },
        data: { year: newYear, modelId, minimumPrice: dto.minimumPrice },
        include: carInclude,
      });
      if (modelId !== car.modelId) await this.dropIfEmpty(tx, car.modelId, car.model.makeId);
      return updated;
    });
  }

  /** Deletes a year; refused while issued policies point to it (they would lose their car). */
  async deleteFull(id: number) {
    return this.prisma.$transaction(async (tx) => {
      const car = await tx.carYear.findUnique({
        where: { id },
        include: carInclude,
      });

      if (!car) {
        throw new NotFoundException("Car not found");
      }
      if (car._count.insuranceDocumentCarInfos > 0)
        throw new ConflictException({
          message: "Policies were issued for this car; it cannot be deleted",
          code: "CAR_IN_USE",
          count: car._count.insuranceDocumentCarInfos,
        });

      await tx.carYear.delete({ where: { id } });
      await this.dropIfEmpty(tx, car.modelId, car.model.makeId);

      return { message: "Car deleted successfully" };
    });
  }
}
