import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "src/prisma/prisma.service";
import { CreatePlanDto, UpdatePlanDto } from "./plan.dto";
import { InsuranceTypeEnum } from "@prisma/client";

/** What uses a plan: companies offering it, their prices, and issued policies. */
const usage = {
  _count: {
    select: {
      companyPlan: true,
      carRules: true,
      healthRules: true,
      lifeRules: true,
      insuranceDocuments: true,
    },
  },
} as const;

@Injectable()
export class PlansService {
  constructor(private readonly prisma: PrismaService) {}

  /** Same name and insurance type twice would confuse customers (and is a unique key). */
  private async assertNameFree(
    name: string,
    insuranceType: InsuranceTypeEnum,
    exceptId?: number,
  ) {
    const exists = await this.prisma.insurancePlan.findFirst({
      where: {
        name: { equals: name.trim(), mode: "insensitive" },
        insuranceType,
        ...(exceptId ? { NOT: { id: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (exists)
      throw new BadRequestException({
        message: "Plan already exists with the same name and insurance type",
        code: "PLAN_NAME_TAKEN",
      });
  }

  /** The app shows Arabic and English features side by side, by position. */
  private static assertFeatures(en?: string[], ar?: string[]) {
    if (en === undefined && ar === undefined) return;
    if ((en ?? []).length !== (ar ?? []).length || [...(en ?? []), ...(ar ?? [])].some((f) => !f))
      throw new BadRequestException({
        message: "Every feature needs an Arabic and an English text",
        code: "PLAN_FEATURES_MISMATCH",
      });
  }

  async create(dto: CreatePlanDto) {
    PlansService.assertFeatures(dto.description, dto.arDescription);
    await this.assertNameFree(dto.name, dto.insuranceType);

    return this.prisma.insurancePlan.create({
      data: {
        name: dto.name,
        arName: dto.arName,
        description: dto.description,
        arDescription: dto.arDescription,
        insuranceType: dto.insuranceType,
        // Only health plans can be group plans.
        forHealthGroups:
          dto.insuranceType === InsuranceTypeEnum.HEALTH && dto.forHealthGroups,
        hint: dto.hint,
        arHint: dto.arHint,
        recommend: dto.recommend,
      },
    });
  }

  /** Dashboard list: every plan with what uses it. */
  async findAllAdmin() {
    const results = await this.prisma.insurancePlan.findMany({
      where: { forDiscountCard: false },
      include: usage,
      orderBy: [{ id: "asc" }],
    });
    return { results };
  }

  async findAll(type?: InsuranceTypeEnum, forHealthGroups?: boolean) {
    const results = await this.prisma.insurancePlan.findMany({
      where: {
        insuranceType: type || undefined,
        forHealthGroups: forHealthGroups,
        forDiscountCard: false,
      },
      orderBy: [{ id: "asc" }],
    });

    return { results };
  }

  async findAllForDiscountCard() {
    const results = await this.prisma.insurancePlan.findMany({
      where: {
        forDiscountCard: true,
      },
      select: {
        id: true,
        name: true,
        arName: true,
        hint: true,
        arHint: true,
        description: true,
        arDescription: true,
      },
      orderBy: [{ id: "asc" }],
    });

    return { results };
  }

  async findByType(type: InsuranceTypeEnum, forHealthGroups: boolean) {
    return this.prisma.insurancePlan.findMany({
      where: {
        insuranceType: type,
        forHealthGroups: forHealthGroups,
        forDiscountCard: false,
      },
    });
  }

  async findById(id: number) {
    return this.prisma.insurancePlan.findUnique({
      where: {
        id: id,
      },
    });
  }

  async update(id: number, dto: UpdatePlanDto) {
    const plan = await this.prisma.insurancePlan.findUnique({
      where: { id },
      include: usage,
    });

    if (!plan) {
      throw new NotFoundException("Insurance plan not found");
    }

    PlansService.assertFeatures(
      dto.description ?? (dto.arDescription ? plan.description : undefined),
      dto.arDescription ?? (dto.description ? plan.arDescription : undefined),
    );

    const type = dto.insuranceType ?? plan.insuranceType;
    const group =
      type === InsuranceTypeEnum.HEALTH &&
      (dto.forHealthGroups ?? plan.forHealthGroups);
    const c = plan._count;
    const prices = c.carRules + c.healthRules + c.lifeRules;

    // Prices and policies belong to the plan's type: a car plan's prices mean nothing for health.
    if (type !== plan.insuranceType && (prices || c.insuranceDocuments))
      throw new ConflictException({
        message: "This plan has prices or policies; its insurance type cannot change",
        code: "PLAN_TYPE_LOCKED",
      });
    if (group !== plan.forHealthGroups && c.insuranceDocuments)
      throw new ConflictException({
        message: "This plan has policies; it cannot switch between individual and group health",
        code: "PLAN_TYPE_LOCKED",
      });

    if (
      (dto.name !== undefined && dto.name.toLowerCase() !== plan.name.toLowerCase()) ||
      type !== plan.insuranceType
    )
      await this.assertNameFree(dto.name ?? plan.name, type, id);

    return this.prisma.insurancePlan.update({
      where: { id },
      data: {
        arName: dto.arName,
        name: dto.name,
        description: dto.description,
        arDescription: dto.arDescription,
        insuranceType: dto.insuranceType,
        hint: dto.hint,
        arHint: dto.arHint,
        recommend: dto.recommend,
        forHealthGroups: group,
      },
    });
  }

  /**
   * Deleting a plan also deletes every company's prices for it, and the database
   * would delete its policies too: refuse while any policy uses it.
   */
  async remove(id: number) {
    const plan = await this.prisma.insurancePlan.findUnique({
      where: { id },
      include: usage,
    });

    if (!plan) {
      throw new NotFoundException("Insurance plan not found");
    }
    if (plan._count.insuranceDocuments > 0)
      throw new ConflictException({
        message: "Policies were issued under this plan; it cannot be deleted",
        code: "PLAN_IN_USE",
        count: plan._count.insuranceDocuments,
      });

    await this.prisma.insurancePlan.delete({
      where: { id },
    });

    return { message: "Insurance plan deleted successfully" };
  }
}
