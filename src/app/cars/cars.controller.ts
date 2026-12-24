import {
  BadRequestException,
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
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import {
  CreateCarFullDto,
  CreateCarMakeDto,
  CreateCarModelDto,
  CreateCarYearDto,
  CreateCarYearsDto,
  GetCarsDto,
  RenameDto,
  UpdateCarFullDto,
} from "./car.dto";
import { CarsService } from "./cars.service";
import { JwtAuthGuard } from "src/middlewares/jwt-auth.guard";
import { FileInterceptor } from "@nestjs/platform-express";
import { PrismaService } from "src/prisma/prisma.service";
import { assertActiveAdmin } from "src/middlewares/assert-admin";

type AuthedRequest = { user?: { id?: number } };
const ADMIN_ONLY = "Only admins can change the car list";

@Controller("cars")
export class CarsController {
  constructor(
    private service: CarsService,
    private prisma: PrismaService,
  ) {}

  private admin(req: AuthedRequest) {
    return assertActiveAdmin(this.prisma, req.user, ADMIN_ONLY);
  }

  // ---------- Admin ----------
  @UseGuards(JwtAuthGuard)
  @Post("make")
  async createMake(@Req() req: AuthedRequest, @Body() dto: CreateCarMakeDto) {
    await this.admin(req);
    return this.service.createMake(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("model")
  async createModel(@Req() req: AuthedRequest, @Body() dto: CreateCarModelDto) {
    await this.admin(req);
    return this.service.createModel(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("year")
  async createYear(@Req() req: AuthedRequest, @Body() dto: CreateCarYearDto) {
    await this.admin(req);
    return this.service.createYear(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Post("full")
  async createCarFull(@Req() req: AuthedRequest, @Body() dto: CreateCarFullDto) {
    await this.admin(req);
    return this.service.createCarFull(dto);
  }

  /** One make and model with several years at once. */
  @UseGuards(JwtAuthGuard)
  @Post("years/bulk")
  async createCarYears(@Req() req: AuthedRequest, @Body() dto: CreateCarYearsDto) {
    await this.admin(req);
    return this.service.createCarYears(dto);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("makes/:id")
  async renameMake(
    @Req() req: AuthedRequest,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: RenameDto,
  ) {
    await this.admin(req);
    return this.service.renameMake(id, dto.name);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("models/:id")
  async renameModel(
    @Req() req: AuthedRequest,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: RenameDto,
  ) {
    await this.admin(req);
    return this.service.renameModel(id, dto.name);
  }

  // ---------- Public ----------
  @UseGuards(JwtAuthGuard)
  @Get("getAll")
  getCars(@Query() query: GetCarsDto) {
    return this.service.getCars(query);
  }

  // Had no guard at all: anyone could rewrite the car list and its prices.
  @UseGuards(JwtAuthGuard)
  @Post("upload")
  @UseInterceptors(
    FileInterceptor("file", {
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_req, file, cb) =>
        /\.(csv|xlsx)$/i.test(file.originalname)
          ? cb(null, true)
          : cb(new BadRequestException("Unsupported file type"), false),
    }),
  )
  async uploadCars(
    @Req() req: AuthedRequest,
    @UploadedFile() file: Express.Multer.File,
  ) {
    await this.admin(req);
    return this.service.bulkUpload(file);
  }

  @UseGuards(JwtAuthGuard)
  @Patch(":id")
  async updateFull(
    @Req() req: AuthedRequest,
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: UpdateCarFullDto,
  ) {
    await this.admin(req);
    return this.service.updateFull(id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(":id")
  async deleteFull(@Req() req: AuthedRequest, @Param("id", ParseIntPipe) id: number) {
    await this.admin(req);
    return this.service.deleteFull(id);
  }

  @Get("makes")
  getAllMakes() {
    return this.service.getAllMakes();
  }

  @Get("models/:makeId")
  getModelsByMake(@Param("makeId", ParseIntPipe) makeId: number) {
    return this.service.getModelsByMake(makeId);
  }

  @Get("years/:modelId")
  getYearsByModel(@Param("modelId", ParseIntPipe) modelId: number) {
    return this.service.getYearsByModel(modelId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(":id")
  getOne(@Param("id", ParseIntPipe) id: number) {
    return this.service.getOne(id);
  }
}
