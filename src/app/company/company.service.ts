import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ForbiddenException,
} from "@nestjs/common";
import { PrismaService } from "src/prisma/prisma.service";
import {
  CreateCompanyDto,
  UpdateCompanyDto,
  UpdateCompanyPlanDto,
} from "./company.dto";
import { LoggedInUserType } from "../auth/auth.dto";
import { PaymentType } from "@prisma/client";

@Injectable()
export class CompanyService {
  constructor(private prisma: PrismaService) {}

  // helper inside CompanyService
  private buildPaymentData(dto: CreateCompanyDto) {
    if (!dto.paymentType) {
      return {
        paymentType: null,
        paymentLink: null,
        bankName: null,
        accountNumber: null,
      };
    }

    if (dto.paymentType === PaymentType.PAYMENT_LINK) {
      return {
        paymentType: PaymentType.PAYMENT_LINK,
        paymentLink: dto.paymentLink,
        bankName: null,
        accountNumber: null,
      };
    }

    // BANK_ACCOUNT
    return {
      paymentType: PaymentType.BANK_ACCOUNT,
      paymentLink: null,
      bankName: dto.bankName,
      accountNumber: dto.accountNumber,
    };
  }
  /* ================= CREATE COMPANY ================= */
  async create(dto: CreateCompanyDto) {
    const emailExists = await this.prisma.insuranceCompany.findUnique({
      where: { email: dto.email },
      select: { id: true },
    });

    if (emailExists) {
      throw new BadRequestException("Email already exists");
    }

    return this.prisma.insuranceCompany.create({
      data: {
        name: dto.name,
        arName: dto.arName,
        logo: dto.logo,
        refundEmail: dto.link,
        email: dto.email,
        companyType: dto.companyType,
        insuranceTypes: dto.insuranceTypes,
        ...this.buildPaymentData(dto),
        companyPlans: {
          create: dto.plans.map((plan) => ({
            planId: plan.planId,
            features: plan.features,
            arFeatures: plan.arFeatures,
          })),
        },
      },
    });
  }

  /* ================= GET ALL (PAGINATION + FILTERS) ================= */
  async findAll(params: {
    page?: number;
    size?: number;
    companyType?: string;
    insuranceType?: string;
    search?: string;
  }) {
    const page = params.page ?? 1;
    const size = params.size ?? 10;

    const where: any = {};

    if (params.companyType) {
      where.companyType = params.companyType;
    }

    if (params.insuranceType) {
      where.insuranceTypes = {
        has: params.insuranceType,
      };
    }

    if (params.search) {
      where.OR = [
        { name: { contains: params.search, mode: "insensitive" } },
        { email: { contains: params.search, mode: "insensitive" } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.insuranceCompany.findMany({
        where,
        skip: (page - 1) * size,
        take: size,
        select: {
          id: true,
          name: true,
          arName: true,
          email: true,
          logo: true,
          refundEmail: true,
          companyType: true,
          insuranceTypes: true,
          paymentType: true,
          paymentLink: true,
          bankName: true,
          accountNumber: true,
          ruleType: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.insuranceCompany.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        size,
        total,
        pages: Math.ceil(total / size),
      },
    };
  }

  /* ================= GET ONE ================= */
  async findOne(id: number) {
    const company = await this.prisma.insuranceCompany.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        arName: true,
        email: true,
        logo: true,
        refundEmail: true,
        companyType: true,
        insuranceTypes: true,
        ruleType: true,
        paymentType: true,
        paymentLink: true,
        bankName: true,
        accountNumber: true,
        companyPlans: {
          select: {
            id: true,
            features: true,
            arFeatures: true,
            planId: true,
          },
        },
        createdAt: true,
      },
    });

    if (!company) throw new NotFoundException("Company not found");

    return company;
  }

  /* ================= UPDATE COMPANY ================= */
  async update(id: number, dto: CreateCompanyDto) {
    await this.findOne(id);

    return this.prisma.insuranceCompany.update({
      where: { id },
      data: {
        name: dto.name,
        arName: dto.arName,
        logo: dto.logo,
        refundEmail: dto.link,
        email: dto.email,
        companyType: dto.companyType,
        insuranceTypes: dto.insuranceTypes,
        ...this.buildPaymentData(dto),
        companyPlans: {
          deleteMany: {},
          create: dto.plans.map((plan) => ({
            planId: plan.planId,
            features: plan.features,
            arFeatures: plan.arFeatures,
          })),
        },
      },
    });
  }

  /* ================= UPDATE PLAN FEATURES ================= */
  async updatePlanFeatures(
    companyId: number,
    planId: number,
    dto: UpdateCompanyPlanDto,
  ) {
    const plan = await this.prisma.companyPlan.findUnique({
      where: {
        companyId_planId: {
          companyId,
          planId,
        },
      },
    });

    if (!plan) throw new NotFoundException("Company plan not found");

    return this.prisma.companyPlan.update({
      where: {
        companyId_planId: {
          companyId,
          planId,
        },
      },
      data: {
        features: dto.features,
        arFeatures: dto.arFeatures,
      },
    });
  }

  /* ================= DELETE PLAN FEATURES ================= */
  async deletePlan(companyId: number, planId: number) {
    return this.prisma.companyPlan.delete({
      where: {
        companyId_planId: {
          companyId,
          planId,
        },
      },
    });
  }

  /* ================= DELETE COMPANY ================= */
  async remove(id: number) {
    await this.findOne(id);

    return this.prisma.insuranceCompany.delete({
      where: { id },
    });
  }

  async getStatistics(loggedInUser: LoggedInUserType) {
    // Dashboard totals: admins see everything, partners only their own data.
    if (!["ADMIN", "PARTNER"].includes(loggedInUser.role))
      throw new ForbiddenException();
    const partnerId =
      loggedInUser.role === "PARTNER" ? Number(loggedInUser.id) : null;

    const totalUsers = await this.prisma.user.count({
      where: {
        role: "CLIENT",
        createdByPartnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
    });

    const totalPartners = await this.prisma.user.count({
      where: {
        role: loggedInUser.role === "PARTNER" ? "SALES" : "PARTNER",
        createdByPartnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
    });

    const totalCompanies = await this.prisma.insuranceCompany.count();

    const totalDocuments = await this.prisma.insuranceDocument.count({
      where: {
        partnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
    });

    const totalConfirmed = await this.prisma.insuranceDocument.count({
      where: {
        confirmed: true,
        partnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
    });

    const totalNotConfirmed = await this.prisma.insuranceDocument.count({
      where: {
        confirmed: false,
        partnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
    });

    const companiesDocuments = await this.prisma.insuranceDocument.groupBy({
      by: ["companyId"],
      _count: {
        id: true,
      },
    });

    const salesDocuments = await this.prisma.insuranceDocument.groupBy({
      by: ["salesId"],
      _count: {
        id: true,
      },
    });

    const companies = await this.prisma.insuranceCompany.findMany({
      select: {
        id: true,
        name: true,
      },
    });

    const sales = await this.prisma.user.findMany({
      where: {
        role: "SALES",
        createdByPartnerId:
          loggedInUser.role === "PARTNER" ? loggedInUser.id : undefined,
      },
      select: {
        id: true,
        name: true,
      },
    });
    const documentsMap = new Map(
      companiesDocuments.map((c) => [c.companyId, c._count.id]),
    );

    const documentsSalesMap = new Map(
      salesDocuments.map((c) => [c.salesId, c._count.id]),
    );

    const companiesChart = companies.map((company) => ({
      companyId: company.id,
      companyName: company.name,
      documents: documentsMap.get(company.id) || 0,
    }));

    const salesChart = sales.map((company) => ({
      companyId: company.id,
      companyName: company.name,
      documents: documentsSalesMap.get(company.id) || 0,
    }));

    // Premiums collected through the app (documents + renewals), all time and per month (Cairo time).
    const [paidDocuments, paidRenewals, monthlyRows] = await Promise.all([
      this.prisma.insuranceDocument.aggregate({
        _sum: { approvedAmountCents: true },
        where: { paid: true, partnerId: partnerId ?? undefined },
      }),
      this.prisma.insuranceDocumentRenew.aggregate({
        _sum: { approvedAmountCents: true },
        where: {
          paid: true,
          insuranceDocument: partnerId ? { partnerId } : undefined,
        },
      }),
      this.prisma.$queryRaw<
        Array<{ month: string; documents: number; collectedCents: bigint }>
      >`
        WITH months AS (
          SELECT generate_series(
            date_trunc('month', now() AT TIME ZONE 'Africa/Cairo') - interval '5 months',
            date_trunc('month', now() AT TIME ZONE 'Africa/Cairo'),
            interval '1 month'
          ) AS month
        ),
        docs AS (
          SELECT date_trunc('month', "createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Cairo') AS month,
                 count(*)::int AS documents
          FROM "InsuranceDocument"
          WHERE ${partnerId}::int IS NULL OR "partnerId" = ${partnerId}::int
          GROUP BY 1
        ),
        paid AS (
          SELECT date_trunc('month', p."paidAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Cairo') AS month,
                 sum(p.amount)::bigint AS collected
          FROM (
            SELECT d."paidAt", d."approvedAmountCents" AS amount
            FROM "InsuranceDocument" d
            WHERE d.paid AND d."paidAt" IS NOT NULL AND d."approvedAmountCents" IS NOT NULL
              AND (${partnerId}::int IS NULL OR d."partnerId" = ${partnerId}::int)
            UNION ALL
            SELECT r."paidAt", r."approvedAmountCents"
            FROM "InsuranceDocumentRenew" r
            JOIN "InsuranceDocument" d ON d.id = r."insuranceDocumentId"
            WHERE r.paid AND r."paidAt" IS NOT NULL AND r."approvedAmountCents" IS NOT NULL
              AND (${partnerId}::int IS NULL OR d."partnerId" = ${partnerId}::int)
          ) p
          GROUP BY 1
        )
        SELECT to_char(m.month, 'YYYY-MM') AS month,
               coalesce(d.documents, 0)::int AS documents,
               coalesce(p.collected, 0)::bigint AS "collectedCents"
        FROM months m
        LEFT JOIN docs d ON d.month = m.month
        LEFT JOIN paid p ON p.month = m.month
        ORDER BY m.month`,
    ]);
    const monthly = monthlyRows.map((row) => ({
      month: row.month,
      documents: Number(row.documents),
      collectedCents: Number(row.collectedCents),
    }));

    return {
      totalUsers,
      totalPartners,
      totalCompanies,
      totalDocuments,
      totalConfirmed,
      totalNotConfirmed,
      companiesChart:
        loggedInUser.role === "PARTNER" ? salesChart : companiesChart,
      collectedCents:
        (paidDocuments._sum.approvedAmountCents ?? 0) +
        (paidRenewals._sum.approvedAmountCents ?? 0),
      collectedThisMonthCents: monthly.at(-1)?.collectedCents ?? 0,
      monthly,
    };
  }
}
