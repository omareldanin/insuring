import {
  Body,
  Controller,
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
import { RulesService } from "./rules.service";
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
import { JwtAuthGuard } from "src/middlewares/jwt-auth.guard";
import { NoFilesInterceptor } from "@nestjs/platform-express";
import { LoggedInUserType } from "../auth/auth.dto";

type AuthedRequest = { user?: LoggedInUserType };

@Controller("rules")
export class RulesController {
  constructor(private readonly service: RulesService) {}

  /* ========= CREATE / EDIT RULES (admins) ========= */
  @UseGuards(JwtAuthGuard)
  @Post("health")
  async createHealth(
    @Req() req: AuthedRequest,
    @Body() dto: CreateHealthRulesDto,
  ) {
    await this.service.assertAdmin(req.user);
    return this.service.upsertHealthRules(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("life")
  async createLife(@Req() req: AuthedRequest, @Body() dto: CreateLifeRulesDto) {
    await this.service.assertAdmin(req.user);
    return this.service.upsertLifeRules(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("car")
  async upsert(
    @Req() req: AuthedRequest,
    @Body() dto: CreateCarRuleDto & { id?: number },
  ) {
    await this.service.assertAdmin(req.user);
    return this.service.upsertCarRule(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("car/ranges")
  async upsertCarRanges(
    @Req() req: AuthedRequest,
    @Body() dto: CreateCarRangesDto,
  ) {
    await this.service.assertAdmin(req.user);
    return this.service.upsertCarRanges(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("car/groups/:id")
  async updateCarGroup(
    @Req() req: AuthedRequest,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: UpdateCarGroupDto,
  ) {
    await this.service.assertAdmin(req.user);
    return this.service.updateCarGroup(id, dto);
  }
  /* ========= GET OFFERS ========= */

  @Get("getRules")
  getAll(
    @Query("planId") planId?: number,
    @Query("insuranceCompanyId") insuranceCompanyId?: number,
  ) {
    return this.service.getAllRules({
      planId: planId ? +planId : undefined,
      insuranceCompanyId: insuranceCompanyId ? +insuranceCompanyId : undefined,
    });
  }

  // @UseGuards(JwtAuthGuard)
  @UseInterceptors(NoFilesInterceptor())
  @Post("health/offers")
  getHealthOffers(@Body() dto: GetOffersDto) {
    return this.service.getHealthOffers(dto);
  }

  // @UseGuards(JwtAuthGuard)
  @UseInterceptors(NoFilesInterceptor())
  @Post("family/health/offers")
  getFamilyHealthOffers(@Body() dto: GetFamilyOffersDto) {
    return this.service.getHealthFamilyOffers(dto);
  }

  @UseGuards(JwtAuthGuard)
  @UseInterceptors(NoFilesInterceptor())
  @Post("life/offers")
  getLifeOffers(@Body() dto: GetOffersDto) {
    return this.service.getLifeOffers(dto);
  }

  // @UseGuards(JwtAuthGuard)
  @UseInterceptors(NoFilesInterceptor())
  @Post("car/offers")
  getOffers(@Body() dto: GetCarOffersDto) {
    return this.service.getCarOffers(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("health/delete")
  async deleteHealth(@Req() req: AuthedRequest, @Body() dto: DeleteRulesDto) {
    await this.service.assertAdmin(req.user);
    return this.service.deleteHealthRules(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("life/delete")
  async deleteLife(@Req() req: AuthedRequest, @Body() dto: DeleteRulesDto) {
    await this.service.assertAdmin(req.user);
    return this.service.deleteLifeRules(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("car/delete")
  async deleteCar(@Req() req: AuthedRequest, @Body() dto: DeleteRulesDto) {
    await this.service.assertAdmin(req.user);
    return this.service.deleteCarRules(dto);
  }

  /** Removes cars from a group (ids are group rows from getRules). */
  @UseGuards(JwtAuthGuard)
  @Post("car/group-items/delete")
  async deleteCarGroupItems(
    @Req() req: AuthedRequest,
    @Body() dto: DeleteRulesDto,
  ) {
    await this.service.assertAdmin(req.user);
    return this.service.deleteCarRulesGroupItem(dto);
  }
}
