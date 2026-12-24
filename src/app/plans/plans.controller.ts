import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { CreatePlanDto, UpdatePlanDto } from "./plan.dto";
import { InsuranceTypeEnum } from "@prisma/client";
import { JwtAuthGuard } from "src/middlewares/jwt-auth.guard";
import { PlansService } from "./plans.service";
import { NoFilesInterceptor } from "@nestjs/platform-express";
import { PrismaService } from "src/prisma/prisma.service";
import { assertActiveAdmin } from "src/middlewares/assert-admin";

type AuthedRequest = { user?: { id?: number } };
const ADMIN_ONLY = "Only admins can manage insurance plans";

@Controller("insurance-plans")
export class PlansController {
  constructor(
    private readonly service: PlansService,
    private readonly prisma: PrismaService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @UseInterceptors(NoFilesInterceptor())
  @Post("/create")
  async create(@Req() req: AuthedRequest, @Body() dto: CreatePlanDto) {
    await assertActiveAdmin(this.prisma, req.user, ADMIN_ONLY);
    return this.service.create(dto);
  }

  /** Dashboard: all plans with the companies, prices and policies that use each. */
  @UseGuards(JwtAuthGuard)
  @Get("/admin/all")
  async findAllAdmin(@Req() req: AuthedRequest) {
    await assertActiveAdmin(this.prisma, req.user, ADMIN_ONLY);
    return this.service.findAllAdmin();
  }

  @Get("/getAll")
  findAll(
    @Query("type") type: InsuranceTypeEnum,
    @Query("forHealthGroups") forHealthGroups: boolean,
  ) {
    return this.service.findAll(type, forHealthGroups);
  }

  @Get("/cards")
  findAllCards() {
    return this.service.findAllForDiscountCard();
  }

  @UseGuards(JwtAuthGuard)
  @Patch(":id")
  async update(
    @Req() req: AuthedRequest,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: UpdatePlanDto,
  ) {
    await assertActiveAdmin(this.prisma, req.user, ADMIN_ONLY);
    return this.service.update(id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get(":id")
  getOne(@Param("id", ParseIntPipe) id: number) {
    return this.service.findById(id);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(":id")
  async remove(@Req() req: AuthedRequest, @Param("id", ParseIntPipe) id: number) {
    await assertActiveAdmin(this.prisma, req.user, ADMIN_ONLY);
    return this.service.remove(id);
  }
}
