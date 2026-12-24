import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "src/prisma/prisma.service";
import {
  CreateCarRangesDto,
  CreateCarRuleDto,
  CreateHealthRulesDto,
  CreateLifeRulesDto,
  DeleteRulesDto,
  GetCarOffersDto,
  GetFamilyOffersDto,
  GetOffersDto,
  UpdateCarGroupDto,
} from "./rules.dto";
import {
  CarRuleType,
  CarTypeEnum,
  InsuranceTypeEnum,
  Prisma,
  UserRole,
} from "@prisma/client";
import {
  assertPercent,
  assertPrice,
  assertValidRanges,
  carKey,
  groupBy,
  sameName,
} from "./rules.validation";

@Injectable()
export class RulesService {
  constructor(private prisma: PrismaService) {}

  /* ================= ADMIN CHECK ================= */
  /** Only an active admin may change prices. */
  async assertAdmin(actor?: { id?: number }) {
    if (!actor || !Number.isSafeInteger(actor.id))
      throw new UnauthorizedException();
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { role: true, active: true, deleted: true },
    });
    if (!user || !user.active || user.deleted)
      throw new UnauthorizedException();
    if (user.role !== UserRole.ADMIN)
      throw new ForbiddenException({
        message: "Only admins can change prices",
        code: "FORBIDDEN",
      });
  }

  private assertFound(wanted: number[], found: { id: number }[]) {
    const ids = new Set(found.map((r) => r.id));
    const missing = wanted.filter((id) => !ids.has(id));
    if (missing.length)
      throw new NotFoundException({
        message: "Some of these prices no longer exist; refresh the page",
        code: "RULE_NOT_FOUND",
        ids: missing,
      });
  }

  /* ================= CREATE HEALTH RULES (BULK) ================= */
  async upsertHealthRules(dto: CreateHealthRulesDto) {
    for (const rule of dto.rules) assertPrice(rule.price);

    return this.prisma.$transaction(async (tx) => {
      const ids = dto.rules.map((r) => r.id).filter((id): id is number => !!id);
      if (ids.length)
        this.assertFound(
          ids,
          await tx.healthRules.findMany({
            where: { id: { in: ids } },
            select: { id: true },
          }),
        );

      const segments = groupBy(
        dto.rules,
        (r) => `${r.insuranceCompanyId}|${r.planId}|${r.gender}`,
      );
      for (const items of segments.values()) {
        const { insuranceCompanyId, planId, gender } = items[0];
        const existing = await tx.healthRules.findMany({
          where: { insuranceCompanyId, planId, gender },
          select: { id: true, from: true, to: true },
        });
        assertValidRanges(items, existing);
      }

      const saved = [];
      for (const rule of dto.rules) {
        const data = {
          from: rule.from,
          to: rule.to,
          gender: rule.gender,
          insuranceType: InsuranceTypeEnum.HEALTH,
          price: rule.price,
          planId: rule.planId,
          insuranceCompanyId: rule.insuranceCompanyId,
        };
        saved.push(
          rule.id
            ? await tx.healthRules.update({ where: { id: rule.id }, data })
            : await tx.healthRules.create({ data }),
        );
      }
      return saved;
    });
  }

  /* ================= CREATE LIFE RULES (BULK) ================= */
  async upsertLifeRules(dto: CreateLifeRulesDto) {
    for (const rule of dto.rules) assertPercent(rule.persitage);

    return this.prisma.$transaction(async (tx) => {
      const ids = dto.rules.map((r) => r.id).filter((id): id is number => !!id);
      if (ids.length)
        this.assertFound(
          ids,
          await tx.lifeRules.findMany({
            where: { id: { in: ids } },
            select: { id: true },
          }),
        );

      const segments = groupBy(
        dto.rules,
        (r) => `${r.insuranceCompanyId}|${r.planId}|${r.gender}|${r.years}`,
      );
      for (const items of segments.values()) {
        const { insuranceCompanyId, planId, gender, years } = items[0];
        const existing = await tx.lifeRules.findMany({
          where: { insuranceCompanyId, planId, gender, years },
          select: { id: true, from: true, to: true },
        });
        assertValidRanges(items, existing);
      }

      const saved = [];
      for (const rule of dto.rules) {
        const data = {
          from: rule.from,
          to: rule.to,
          gender: rule.gender,
          insuranceType: InsuranceTypeEnum.LIFE,
          persitage: rule.persitage,
          planId: rule.planId,
          insuranceCompanyId: rule.insuranceCompanyId,
          years: rule.years,
        };
        saved.push(
          rule.id
            ? await tx.lifeRules.update({ where: { id: rule.id }, data })
            : await tx.lifeRules.create({ data }),
        );
      }
      return saved;
    });
  }

  /* ================= CAR VALUE RANGES (BULK) ================= */
  async upsertCarRanges(dto: CreateCarRangesDto) {
    for (const rule of dto.rules) assertPercent(rule.persitage);

    return this.prisma.$transaction(async (tx) => {
      const ids = dto.rules.map((r) => r.id).filter((id): id is number => !!id);
      if (ids.length)
        this.assertFound(
          ids,
          await tx.carRules.findMany({
            where: { id: { in: ids }, ruleType: CarRuleType.RANGE },
            select: { id: true },
          }),
        );

      await this.assertCarRanges(tx, dto.rules);

      const saved = [];
      for (const rule of dto.rules) {
        const data = {
          ruleType: CarRuleType.RANGE,
          from: rule.from,
          to: rule.to,
          persitage: rule.persitage,
          type: rule.type,
          insuranceType: InsuranceTypeEnum.CAR,
          planId: rule.planId,
          insuranceCompanyId: rule.insuranceCompanyId,
        };
        saved.push(
          rule.id
            ? await tx.carRules.update({ where: { id: rule.id }, data })
            : await tx.carRules.create({ data }),
        );
      }
      return saved;
    });
  }

  private async assertCarRanges(
    tx: Prisma.TransactionClient,
    rules: {
      id?: number;
      from: number;
      to: number;
      type: CarTypeEnum;
      planId: number;
      insuranceCompanyId: number;
    }[],
  ) {
    const segments = groupBy(
      rules,
      (r) => `${r.insuranceCompanyId}|${r.planId}|${r.type}`,
    );
    for (const items of segments.values()) {
      const { insuranceCompanyId, planId, type } = items[0];
      const existing = await tx.carRules.findMany({
        where: {
          insuranceCompanyId,
          planId,
          type,
          ruleType: CarRuleType.RANGE,
        },
        select: { id: true, from: true, to: true },
      });
      assertValidRanges(
        items,
        existing.map((r) => ({ id: r.id, from: r.from ?? 0, to: r.to ?? 0 })),
      );
    }
  }

  /* ================= CAR RULE (RANGE or GROUP) ================= */
  async upsertCarRule(dto: CreateCarRuleDto & { id?: number }) {
    assertPercent(dto.persitage);

    return this.prisma.$transaction(async (tx) => {
      const existing = dto.id
        ? await tx.carRules.findUnique({ where: { id: dto.id } })
        : null;
      if (dto.id && !existing)
        throw new NotFoundException({
          message: "Some of these prices no longer exist; refresh the page",
          code: "RULE_NOT_FOUND",
          ids: [dto.id],
        });

      if (dto.ruleType === CarRuleType.RANGE) {
        if (dto.from == null || dto.to == null)
          throw new BadRequestException({
            message: "A range must start at 0 or more and end at or after its start",
            code: "RULE_RANGE_INVALID",
          });
        await this.assertCarRanges(tx, [
          {
            id: dto.id,
            from: dto.from,
            to: dto.to,
            type: dto.type,
            planId: dto.planId,
            insuranceCompanyId: dto.insuranceCompanyId,
          },
        ]);
      }

      /* ---------- group rows to add ---------- */
      const rows: {
        groupName: string;
        makeId: number;
        modelId: number | null;
        year: number;
      }[] = [];
      if (dto.ruleType === CarRuleType.GROUP) {
        const groups = dto.groups ?? [];
        // A new group needs cars; an edit may only change the percentage.
        if (!dto.id && !groups.some((g) => g.cars?.some((c) => c.years?.length)))
          throw new BadRequestException({
            message: "Add at least one car with its years to the group",
            code: "GROUP_NO_CARS",
          });

        const mine = dto.id
          ? await tx.carRuleGroup.findMany({
              where: { ruleId: dto.id },
              select: { makeId: true, modelId: true, year: true },
            })
          : [];
        const already = new Set(mine.map(carKey));

        for (const group of groups)
          for (const car of group.cars ?? [])
            for (const year of car.years ?? []) {
              const row = {
                groupName: group.groupName,
                makeId: car.makeId,
                modelId: car.modelId ?? null,
                year,
              };
              const key = carKey(row);
              if (!already.has(key)) {
                already.add(key);
                rows.push(row);
              }
            }

        const others = await tx.carRuleGroup.findMany({
          where: {
            rule: {
              insuranceCompanyId: dto.insuranceCompanyId,
              planId: dto.planId,
              type: dto.type,
              ruleType: CarRuleType.GROUP,
              ...(dto.id ? { id: { not: dto.id } } : {}),
            },
          },
          select: {
            groupName: true,
            makeId: true,
            modelId: true,
            year: true,
            make: { select: { name: true } },
            model: { select: { name: true } },
          },
        });

        if (!dto.id) {
          const name = groups[0]?.groupName ?? "";
          if (others.some((g) => sameName(g.groupName, name)))
            throw new BadRequestException({
              message: "Another group already has this name",
              code: "GROUP_NAME_TAKEN",
            });
        }

        // A car and year may be priced by one group only, or the app shows two offers.
        const taken = new Map(others.map((g) => [carKey(g), g]));
        const conflicts = rows
          .map((r) => taken.get(carKey(r)))
          .filter((g): g is (typeof others)[number] => !!g);
        if (conflicts.length)
          throw new BadRequestException({
            message: "Some of these cars are already priced by another group",
            code: "GROUP_CAR_CONFLICT",
            conflicts: conflicts.slice(0, 5).map((g) => ({
              make: g.make.name,
              model: g.model?.name ?? null,
              year: g.year,
              groupName: g.groupName,
            })),
            count: conflicts.length,
          });
      }

      const data = {
        ruleType: dto.ruleType,
        persitage: dto.persitage,
        insuranceType: InsuranceTypeEnum.CAR,
        planId: dto.planId,
        insuranceCompanyId: dto.insuranceCompanyId,
        type: dto.type,
        from: dto.ruleType === CarRuleType.RANGE ? dto.from : null,
        to: dto.ruleType === CarRuleType.RANGE ? dto.to : null,
      };
      const rule = dto.id
        ? await tx.carRules.update({ where: { id: dto.id }, data })
        : await tx.carRules.create({ data });

      if (rows.length)
        await tx.carRuleGroup.createMany({
          data: rows.map((r) => ({ ...r, ruleId: rule.id })),
        });

      return {
        success: true,
        ruleId: rule.id,
        mode: dto.id ? "UPDATED" : "CREATED",
        added: rows.length,
      };
    });
  }

  /* ================= EDIT A CAR GROUP (name / percentage) ================= */
  async updateCarGroup(id: number, dto: UpdateCarGroupDto) {
    if (dto.persitage !== undefined) assertPercent(dto.persitage);

    return this.prisma.$transaction(async (tx) => {
      const rule = await tx.carRules.findUnique({ where: { id } });
      if (!rule || rule.ruleType !== CarRuleType.GROUP)
        throw new NotFoundException({
          message: "Some of these prices no longer exist; refresh the page",
          code: "RULE_NOT_FOUND",
          ids: [id],
        });

      if (dto.groupName) {
        const taken = await tx.carRuleGroup.findFirst({
          where: {
            groupName: { equals: dto.groupName, mode: "insensitive" },
            rule: {
              id: { not: id },
              insuranceCompanyId: rule.insuranceCompanyId,
              planId: rule.planId,
              type: rule.type,
              ruleType: CarRuleType.GROUP,
            },
          },
          select: { id: true },
        });
        if (taken)
          throw new BadRequestException({
            message: "Another group already has this name",
            code: "GROUP_NAME_TAKEN",
          });
        await tx.carRuleGroup.updateMany({
          where: { ruleId: id },
          data: { groupName: dto.groupName },
        });
      }

      if (dto.persitage !== undefined)
        await tx.carRules.update({
          where: { id },
          data: { persitage: dto.persitage },
        });

      return { success: true, ruleId: id };
    });
  }

  async getAllRules(filters?: {
    planId?: number;
    insuranceCompanyId?: number;
  }) {
    const whereBase: any = {};

    if (filters?.planId) {
      whereBase.planId = filters.planId;
    }

    if (filters?.insuranceCompanyId) {
      whereBase.insuranceCompanyId = filters.insuranceCompanyId;
    }

    /* ================= HEALTH RULES ================= */
    const healthRules = await this.prisma.healthRules.findMany({
      where: whereBase,
      orderBy: { from: "asc" },
    });

    /* ================= LIFE RULES ================= */
    const lifeRules = await this.prisma.lifeRules.findMany({
      where: whereBase,
      orderBy: { from: "asc" },
    });

    /* ================= CAR RULES ================= */
    const carRules = await this.prisma.carRules.findMany({
      where: whereBase,
      select: {
        id: true,
        from: true,
        to: true,
        persitage: true,
        createdAt: true,
        ruleType: true,
        type: true,
        planId: true,
        carGroups: {
          select: {
            id: true,
            groupName: true,
            makeId: true,
            modelId: true,
            year: true,
            make: {
              select: {
                name: true,
              },
            },
            model: {
              select: {
                name: true,
              },
            },
          },
        },
      },
      orderBy: { from: "asc" },
    });

    /* ================= SPLIT CAR RULES ================= */
    const carByType = carRules.reduce(
      (acc, r) => {
        const type = r.type; // NEW | USED

        if (!acc[type]) {
          acc[type] = {
            range: [],
            groups: [],
          };
        }

        if (r.ruleType === CarRuleType.RANGE) {
          acc[type].range.push({
            id: r.id,
            from: r.from,
            to: r.to,
            type: r.type,
            persitage: r.persitage,
            planId: r.planId,
            createdAt: r.createdAt,
          });
        }

        if (r.ruleType === CarRuleType.GROUP) {
          const groupsMap = new Map<string, any>();

          for (const g of r.carGroups) {
            if (!groupsMap.has(g.groupName)) {
              groupsMap.set(g.groupName, {
                groupName: g.groupName,
                carsMap: new Map<string, any>(),
              });
            }

            const group = groupsMap.get(g.groupName);

            const modelKey = `${g.makeId}-${g.modelId ?? "null"}`;

            if (!group.carsMap.has(modelKey)) {
              group.carsMap.set(modelKey, {
                makeId: g.makeId,
                modelId: g.modelId,
                make: g.make,
                model: g.model,
                years: [],
                items: [],
              });
            }

            const car = group.carsMap.get(modelKey);

            if (!car.years.includes(g.year)) {
              car.years.push(g.year);
            }
            // Row ids, so one car (or one year) can be removed from the group.
            car.items.push({ id: g.id, year: g.year });
          }

          acc[type].groups.push({
            id: r.id,
            persitage: r.persitage,
            type: r.type,
            planId: r.planId,
            createdAt: r.createdAt,
            groups: Array.from(groupsMap.values()).map((g) => ({
              groupName: g.groupName,
              cars: (
                Array.from(g.carsMap.values()) as {
                  make: { name: string };
                  model: { name: string } | null;
                  years: number[];
                }[]
              )
                .map((c) => ({
                  ...c,
                  years: [...c.years].sort((a, b) => a - b),
                }))
                .sort(
                  (a, b) =>
                    a.make.name.localeCompare(b.make.name) ||
                    (a.model?.name ?? "").localeCompare(b.model?.name ?? ""),
                ),
            })),
          });
        }

        return acc;
      },
      {} as Record<string, { range: any[]; groups: any[] }>,
    );

    /* ================= FINAL RESPONSE ================= */
    return {
      health: healthRules,
      life: lifeRules,
      car: carByType,
    };
  }
  /* ================= GET HEALTH OFFERS ================= */
  async getHealthOffers(dto: GetOffersDto) {
    let discount: number | undefined;

    const results = await this.prisma.healthRules.findMany({
      where: {
        planId: dto.planId,
        gender: dto.gender,
        from: { lte: dto.age },
        to: { gte: dto.age },
        insuranceCompany: {
          companyType: dto.companyType,
        },
      },
      select: {
        id: true,
        price: true,
        insuranceCompany: {
          select: {
            id: true,
            name: true,
            logo: true,
            arName: true,
            refundEmail: true,
            companyPlans: {
              where: {
                planId: dto.planId,
              },
              select: {
                features: true,
                arFeatures: true,
              },
            },
          },
        },
      },
    });
    if (dto.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: {
          id: dto.offerId,
        },
      });
      if (!offer) {
        throw new NotFoundException("Offer not found");
      }
      if (!offer.insuranceTypes.includes("HEALTH")) {
        throw new BadRequestException("Offer not Include this type");
      }
      discount = offer.discount;
    }

    const finalResults = results.map((r) => {
      const discountAmount = discount ? (r.price * discount) / 100 : 0;

      return {
        ...r,
        price: r.price,
        discount: discount ?? 0,
        priceAfterDiscount: r.price - discountAmount,
      };
    });

    return {
      results: finalResults,
    };
  }

  async getHealthFamilyOffers(dto: GetFamilyOffersDto) {
    const { planId, members } = dto;

    const offersByCompany = new Map<number, any>();

    let discount: number | undefined;

    if (dto.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: { id: dto.offerId },
      });

      if (!offer) {
        throw new NotFoundException("Offer not found");
      }

      if (!offer.insuranceTypes.includes("HEALTH")) {
        throw new BadRequestException("Offer not include HEALTH type");
      }

      discount = offer.discount;
    }

    for (const member of members) {
      const rules = await this.prisma.healthRules.findMany({
        where: {
          planId,
          insuranceCompany: {
            companyType: dto.companyType,
          },
          gender: member.gender,
          from: { lte: member.age },
          to: { gte: member.age },
        },
        select: {
          id: true,
          price: true,
          insuranceCompany: {
            select: {
              id: true,
              name: true,
              arName: true,
              logo: true,
              refundEmail: true,
              companyPlans: {
                where: { planId },
                select: { features: true, arFeatures: true },
              },
            },
          },
        },
      });

      for (const rule of rules) {
        const companyId = rule.insuranceCompany.id;

        if (!offersByCompany.has(companyId)) {
          offersByCompany.set(companyId, {
            insuranceCompany: rule.insuranceCompany,
            members: [],
            totalPrice: 0,
          });
        }

        const companyOffer = offersByCompany.get(companyId);

        companyOffer.members.push({
          id: rule.id,
          age: member.age,
          gender: member.gender,
          price: rule.price,
        });

        companyOffer.totalPrice += rule.price;
      }
    }

    // ✅ Apply discount on totalPrice here
    const results = Array.from(offersByCompany.values()).map((company) => {
      const discountAmount = discount
        ? (company.totalPrice * discount) / 100
        : 0;

      return {
        ...company,
        totalPrice: company.totalPrice,
        discount: discount ?? 0,
        priceAfterDiscount: company.totalPrice - discountAmount,
      };
    });

    return { results };
  }

  /* ================= GET LIFE OFFERS ================= */
  async getLifeOffers(dto: GetOffersDto) {
    let discount: number | undefined;

    const result = await this.prisma.lifeRules.findMany({
      where: {
        planId: dto.planId,
        insuranceCompany: {
          companyType: dto.companyType,
        },
        gender: dto.gender,
        from: { lte: dto.age },
        to: { gte: dto.age },
        years: dto.years,
      },
      select: {
        id: true,
        persitage: true,
        insuranceCompany: {
          select: {
            id: true,
            name: true,
            logo: true,
            refundEmail: true,
            companyPlans: {
              where: {
                planId: dto.planId,
              },
              select: {
                features: true,
                arFeatures: true,
              },
            },
          },
        },
      },
    });
    if (dto.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: {
          id: dto.offerId,
        },
      });
      if (!offer) {
        throw new NotFoundException("Offer not found");
      }
      if (!offer.insuranceTypes.includes("LIFE")) {
        throw new BadRequestException("Offer not Include this type");
      }
      discount = offer.discount;
    }

    return {
      result: result.map((r) => {
        const finalPrice = (dto.price * r.persitage) / 100;

        const priceAfterDiscount = discount
          ? finalPrice - (finalPrice * discount) / 100
          : finalPrice;

        return {
          ...r,
          finalPrice,
          discount,
          priceAfterDiscount,
        };
      }),
    };
  }

  async getCarOffers(dto: GetCarOffersDto) {
    /* ================= GROUP RULES ================= */
    let discount: number | undefined;

    const year = await this.prisma.carYear.findUnique({
      where: {
        id: dto.year,
      },
    });

    const rules = await this.prisma.carRules.findMany({
      where: {
        planId: dto.planId,
        insuranceCompany: {
          companyType: dto.companyType,
        },
        type: dto.type,
        OR: [
          {
            carGroups: {
              some: {
                makeId: dto.makeId,
                modelId: dto.modelId,
                year: year.year,
              },
            },
          },
          {
            from: { lte: dto.price },
            to: { gte: dto.price },
          },
        ],
      },
      select: {
        id: true,
        persitage: true,
        from: true,
        to: true,
        carGroups: {
          where: {
            makeId: dto.makeId,
            modelId: dto.modelId,
            year: year.year,
          },
        },
        insuranceCompany: {
          select: {
            id: true,
            name: true,
            logo: true,
            companyPlans: {
              where: {
                planId: dto.planId,
              },
              select: {
                features: true,
                arFeatures: true,
              },
            },
          },
        },
      },
    });

    const rulesByCompany = new Map<number, typeof rules>();

    for (const rule of rules) {
      const companyId = rule.insuranceCompany.id;

      if (!rulesByCompany.has(companyId)) {
        rulesByCompany.set(companyId, []);
      }

      rulesByCompany.get(companyId)!.push(rule);
    }

    const finalRules: typeof rules = [];

    for (const [, companyRules] of rulesByCompany) {
      const carSpecific = companyRules.filter(
        (r) => r.carGroups && r.carGroups.length > 0,
      );

      if (carSpecific.length > 0) {
        // ✅ car rules override ranges for THIS company
        finalRules.push(...carSpecific);
      } else {
        // ✅ fallback to price range rules
        finalRules.push(
          ...companyRules.filter(
            (r) => r.from <= dto.price && r.to >= dto.price,
          ),
        );
      }
    }

    if (dto.offerId) {
      const offer = await this.prisma.offers.findUnique({
        where: {
          id: dto.offerId,
        },
      });
      if (!offer) {
        throw new NotFoundException("Offer not found");
      }
      if (!offer.insuranceTypes.includes("CAR")) {
        throw new BadRequestException("Offer not Include this type");
      }
      discount = offer.discount;
    }

    return {
      result: finalRules.map((r) => {
        const finalPrice = (dto.price * r.persitage) / 100;

        const priceAfterDiscount = discount
          ? finalPrice - (finalPrice * discount) / 100
          : finalPrice;

        return {
          ...r,
          finalPrice,
          discount,
          priceAfterDiscount,
          carGroups: [],
        };
      }),
    };
  }

  private inUse(count: number) {
    if (count > 0)
      throw new ConflictException({
        message:
          "Some of these prices are used by issued policies; edit them instead of deleting",
        code: "RULE_IN_USE",
        count,
      });
  }

  async deleteHealthRules(dto: DeleteRulesDto) {
    return this.prisma.$transaction(async (tx) => {
      this.assertFound(
        dto.ids,
        await tx.healthRules.findMany({
          where: { id: { in: dto.ids } },
          select: { id: true },
        }),
      );
      this.inUse(await tx.member.count({ where: { ruleId: { in: dto.ids } } }));
      return tx.healthRules.deleteMany({ where: { id: { in: dto.ids } } });
    });
  }

  async deleteLifeRules(dto: DeleteRulesDto) {
    return this.prisma.$transaction(async (tx) => {
      this.assertFound(
        dto.ids,
        await tx.lifeRules.findMany({
          where: { id: { in: dto.ids } },
          select: { id: true },
        }),
      );
      this.inUse(
        await tx.insuranceDocumentLifeInfo.count({
          where: { ruleId: { in: dto.ids } },
        }),
      );
      return tx.lifeRules.deleteMany({ where: { id: { in: dto.ids } } });
    });
  }

  /** Deletes car ranges or whole car groups (with their cars). */
  async deleteCarRules(dto: DeleteRulesDto) {
    return this.prisma.$transaction(async (tx) => {
      this.assertFound(
        dto.ids,
        await tx.carRules.findMany({
          where: { id: { in: dto.ids } },
          select: { id: true },
        }),
      );
      this.inUse(
        await tx.insuranceDocumentCarInfo.count({
          where: { ruleId: { in: dto.ids } },
        }),
      );
      return tx.carRules.deleteMany({ where: { id: { in: dto.ids } } });
    });
  }

  /** Removes cars (make/model/year rows) from groups; a group keeps at least one car. */
  async deleteCarRulesGroupItem(dto: DeleteRulesDto) {
    return this.prisma.$transaction(async (tx) => {
      const items = await tx.carRuleGroup.findMany({
        where: { id: { in: dto.ids } },
        select: { id: true, ruleId: true },
      });
      this.assertFound(dto.ids, items);

      for (const ruleId of new Set(items.map((i) => i.ruleId))) {
        const left = await tx.carRuleGroup.count({
          where: { ruleId, id: { notIn: dto.ids } },
        });
        if (left === 0)
          throw new BadRequestException({
            message: "A group needs at least one car; delete the group instead",
            code: "GROUP_EMPTY",
          });
      }

      return tx.carRuleGroup.deleteMany({ where: { id: { in: dto.ids } } });
    });
  }
}
