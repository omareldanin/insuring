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
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import {
  DOCUMENT_STATUSES,
  DocumentService,
  DocumentStatus,
  RENEWAL_STATUSES,
  RenewalStatus,
} from "./document.service";
import {
  UploadFieldsInterceptor,
  UploadImageInterceptor,
  UploadMembersInterceptor,
} from "src/middlewares/file-upload.interceptor";
import { JwtAuthGuard } from "src/middlewares/jwt-auth.guard";
import { LoggedInUserType } from "../auth/auth.dto";
import {
  createCarDocumentDto,
  CreateGroupHealthDocDto,
  createHealthDocumentDto,
  createLifeDocumentDto,
  CreateRefundDto,
  CreateRenewDto,
  ConfirmRenewalDto,
  updateDocument,
  UpdateRefundDto,
  UpdateRenewDto,
  REFUND_STATUSES,
  RefundStatus,
} from "./document.dto";
import { InsuranceTypeEnum } from "@prisma/client";
import { NoFilesInterceptor } from "@nestjs/platform-express";
import { UpdateDocumentDto } from "./update-document.dto";
import { ParseDocumentDataPipe } from "./parse-json-body.pipe";

/** Member photo slots accepted by PATCH /document/update/:id. */
const MAX_EDITABLE_MEMBERS = 20;

@Controller("document")
export class DocumentController {
  constructor(private readonly service: DocumentService) {}

  private parseMembers(
    body: any,
    files: Express.Multer.File[],
    folder = "health",
  ): CreateGroupHealthDocDto {
    const members: any[] = [];

    let companyTaxRegister: string | undefined;
    let companyCommercialRegister: string | undefined;

    // ✅ extract members safely
    if (Array.isArray(body.members)) {
      body.members.forEach((member, index) => {
        members[index] = {
          age: Number(member.age),
          gender: member.gender,
        };
      });
    } else {
      Object.keys(body).forEach((key) => {
        const match = key.match(/^members\[(\d+)]\[(\w+)]$/);
        if (!match) return;

        const index = Number(match[1]);
        const field = match[2];

        if (!members[index]) members[index] = {};

        members[index][field] = field === "age" ? Number(body[key]) : body[key];
      });
    }

    // ✅ attach files
    for (const file of files) {
      if (file.fieldname === "companyTaxRegister") {
        companyTaxRegister = `uploads/${folder}/${file.filename}`;
        continue;
      }

      if (file.fieldname === "companyCommercialRegister") {
        companyCommercialRegister = `uploads/${folder}/${file.filename}`;
        continue;
      }

      const match = file.fieldname.match(/^members\[(\d+)]\[(\w+)]$/);
      if (!match) continue;

      const index = Number(match[1]);
      const field = match[2];

      if (!members[index]) members[index] = {};

      members[index][field] = `uploads/${folder}/${file.filename}`;
    }
    const normalizedMembers = members.filter(Boolean);

    return {
      planId: Number(body.planId),
      offerId: Number(body.offerId),
      companyId: Number(body.companyId),
      type: body.type,
      paidKey: body.paidKey,
      phone: body.phone,
      groupName: body.groupName ?? null,
      companyTaxRegister,
      companyCommercialRegister,

      members: normalizedMembers,
    };
  }

  @UseGuards(JwtAuthGuard)
  @Post("health/group")
  @UploadMembersInterceptor("health")
  async createGroupHealth(
    @Body() body: any,
    @UploadedFiles() files: Express.Multer.File[],
    @Req() req,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    const dto = this.parseMembers(body, files);

    return this.service.createManyHealthDocument(dto, loggedInUser.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post("car")
  @UploadFieldsInterceptor(
    [
      { name: "idFile", maxCount: 1 },
      { name: "driveLicenseFile", maxCount: 1 },
      { name: "carLicenseFile", maxCount: 1 },
    ],
    "car",
  )
  async createCarDocument(
    @Body() body: createCarDocumentDto,
    @UploadedFiles()
    files: {
      idFile?: Express.Multer.File[];
      driveLicenseFile?: Express.Multer.File[];
      carLicenseFile?: Express.Multer.File[];
    },
    @Req() req,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    body.idFile = files.idFile?.[0]
      ? `uploads/car/${files.idFile[0].filename}`
      : undefined;

    body.driveLicenseFile = files.driveLicenseFile?.[0]
      ? `uploads/car/${files.driveLicenseFile[0].filename}`
      : undefined;

    body.carLicenseFile = files.carLicenseFile?.[0]
      ? `uploads/car/${files.carLicenseFile[0].filename}`
      : undefined;

    return this.service.createCarDocument(body, loggedInUser);
  }

  @UseGuards(JwtAuthGuard)
  @Post("life")
  @UploadFieldsInterceptor([{ name: "idFile", maxCount: 1 }], "life")
  async createLifeDocument(
    @Body() body: createLifeDocumentDto,
    @UploadedFiles()
    files: {
      idFile?: Express.Multer.File[];
    },
    @Req() req,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    body.idFile = files.idFile?.[0]
      ? `uploads/life/${files.idFile[0].filename}`
      : undefined;

    return this.service.createLifeDocument(body, loggedInUser.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post("health/individual")
  @UploadFieldsInterceptor(
    [
      { name: "idFile", maxCount: 1 },
      { name: "avatar", maxCount: 1 },
    ],
    "health",
  )
  async createHealthDocument(
    @Body() body: createHealthDocumentDto,
    @UploadedFiles()
    files: {
      idFile?: Express.Multer.File[];
      avatar?: Express.Multer.File[];
    },
    @Req() req,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    body.idFile = files.idFile?.[0]
      ? `uploads/health/${files.idFile[0].filename}`
      : undefined;

    body.avatar = files.avatar?.[0]
      ? `uploads/health/${files.avatar[0].filename}`
      : undefined;

    return this.service.createIndividualHealthDocument(body, loggedInUser.id);
  }

  @UseInterceptors(NoFilesInterceptor())
  @UseGuards(JwtAuthGuard)
  @Post("renew")
  createRenew(@Body() dto: CreateRenewDto, @Req() req) {
    return this.service.createRenew(dto, req.user);
  }

  @UploadImageInterceptor("paymentImage")
  @UseGuards(JwtAuthGuard)
  @Patch("renew/:id")
  updateRenew(
    @Param("id", ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UpdateRenewDto,
    @Req() req,
  ) {
    if (file) {
      dto.paidImage = "uploads/" + file.filename;
    }
    return this.service.updateRenew(id, dto, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Post("refund")
  @UploadFieldsInterceptor(
    [
      { name: "idImage", maxCount: 1 },
      { name: "carLicence", maxCount: 1 },
      { name: "driveLicence", maxCount: 1 },
    ],
    "refund",
  )
  createRefund(
    @Body() body: CreateRefundDto,
    @UploadedFiles() files,
    @Req() req,
  ) {
    body.idImage = files.idImage?.[0]
      ? `uploads/refund/${files.idImage[0].filename}`
      : undefined;

    body.carLicence = files.carLicence?.[0]
      ? `uploads/refund/${files.carLicence[0].filename}`
      : undefined;

    body.driveLicence = files.driveLicence?.[0]
      ? `uploads/refund/${files.driveLicence[0].filename}`
      : undefined;

    return this.service.createRefund(body, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("refund/:id")
  @UploadFieldsInterceptor(
    [
      { name: "idImage", maxCount: 1 },
      { name: "carLicence", maxCount: 1 },
      { name: "driveLicence", maxCount: 1 },
    ],
    "refund",
  )
  updateRefund(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: UpdateRefundDto,
    @UploadedFiles() files,
    @Req() req,
  ) {
    if (files && files.idImage)
      body.idImage = `uploads/refund/${files.idImage[0].filename}`;

    if (files && files.carLicence)
      body.carLicence = `uploads/refund/${files.carLicence[0].filename}`;

    if (files && files.driveLicence)
      body.driveLicence = `uploads/refund/${files.driveLicence[0].filename}`;

    return this.service.updateRefund(id, body, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Get("/getAll")
  async getAll(
    @Req() req,
    @Query("page") page?: string,
    @Query("size") size?: string,
    @Query("companyId") companyId?: string,
    @Query("planId") planId?: string,
    @Query("userId") userId?: string,
    @Query("partnerId") partnerId?: string,
    @Query("confirmed") confirmed?: string,
    @Query("insuranceType") insuranceType?: InsuranceTypeEnum,
    @Query("search") search?: string,
    @Query("status") status?: string,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    if (loggedInUser.role !== "ADMIN") {
      userId = loggedInUser.id + "";
    }

    return this.service.getAll(
      {
        page: page ? Number(page) : undefined,
        size: size ? Number(size) : undefined,
        companyId: companyId ? Number(companyId) : undefined,
        planId: planId ? Number(planId) : undefined,
        userId: userId ? Number(userId) : undefined,
        partnerId: partnerId ? Number(partnerId) : undefined,
        confirmed: confirmed !== undefined ? confirmed === "true" : undefined,
        insuranceType,
        search: typeof search === "string" ? search : undefined,
        status: DOCUMENT_STATUSES.includes(status as DocumentStatus)
          ? (status as DocumentStatus)
          : undefined,
      },
      loggedInUser,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get("renew")
  getAllRenewRequests(
    @Req() req,
    @Query("page") page?: string,
    @Query("size") size?: string,
    @Query("documentId") documentId?: string,
    @Query("confirmed") confirmed?: string,
    @Query("paid") paid?: string,
    @Query("userId") userId?: string,
    @Query("search") search?: string,
    @Query("status") status?: string,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    return this.service.getAllRenewRequests(
      {
        page: page ? Number(page) : undefined,
        size: size ? Number(size) : undefined,
        documentId: documentId ? Number(documentId) : undefined,
        userId: userId ? Number(userId) : undefined,
        confirmed: confirmed !== undefined ? confirmed === "true" : undefined,
        paid: paid !== undefined ? paid === "true" : undefined,
        search: typeof search === "string" ? search : undefined,
        status: RENEWAL_STATUSES.includes(status as RenewalStatus)
          ? (status as RenewalStatus)
          : undefined,
      },
      loggedInUser,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get("refund")
  getAllRefundRequests(
    @Req() req,
    @Query("page") page?: string,
    @Query("size") size?: string,
    @Query("documentId") documentId?: string,
    @Query("status") status?: string,
    @Query("userId") userId?: string,
    @Query("search") search?: string,
  ) {
    const loggedInUser = req.user as LoggedInUserType;

    return this.service.getAllRefundRequests(
      {
        page: page ? Number(page) : undefined,
        size: size ? Number(size) : undefined,
        documentId: documentId ? Number(documentId) : undefined,
        userId: userId ? Number(userId) : undefined,
        status: REFUND_STATUSES.includes(status as RefundStatus)
          ? (status as RefundStatus)
          : undefined,
        search: typeof search === "string" ? search : undefined,
      },
      loggedInUser,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get("byDocumentNumber/:id")
  getOneByDocumentNumber(@Param("id") id: string, @Req() req) {
    return this.service.getOneByDocumentNumber(id, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Get(":id")
  getOne(@Param("id", ParseIntPipe) id: number, @Req() req) {
    return this.service.getOne(id, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("confirm/:id")
  confirmDocument(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: updateDocument,
    @Req() req,
  ) {
    return this.service.confirmDocument(id, body, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("renew/confirm/:id")
  confirmDocumentRenew(
    @Param("id", ParseIntPipe) id: number,
    @Body() dto: ConfirmRenewalDto,
    @Req() req,
  ) {
    return this.service.confirmDocumentRenew(id, dto, req.user);
  }

  @UploadImageInterceptor("paymentImage")
  @UseGuards(JwtAuthGuard)
  @Patch(":id")
  update(
    @Param("id", ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: any,
    @Req() req,
  ) {
    if (file) {
      body.paidImage = "uploads/" + file.filename;
    }
    return this.service.updateDocument(id, body, req.user);
  }

  @UseGuards(JwtAuthGuard)
  @Patch("update/:id")
  @UploadFieldsInterceptor(
    [
      { name: "idImage", maxCount: 1 },
      { name: "carLicence", maxCount: 1 },
      { name: "driveLicence", maxCount: 1 },
      // Health documents: company papers and per-member photos (index matches healthInfo.members).
      { name: "companyCommercialRegister", maxCount: 1 },
      { name: "companyTaxRegister", maxCount: 1 },
      ...Array.from({ length: MAX_EDITABLE_MEMBERS }, (_, i) => [
        { name: `memberImage_${i}`, maxCount: 1 },
        { name: `memberIdImage_${i}`, maxCount: 1 },
      ]).flat(),
    ],
    "documents",
  )
  async updateInfo(
    @Param("id", ParseIntPipe) id: number,
    @Req() req,
    @Body("data", ParseDocumentDataPipe) dto: UpdateDocumentDto, // <-- 'data'
    @UploadedFiles()
    files: Record<string, Express.Multer.File[] | undefined>,
  ) {
    return this.service.updateDocumentInfo(id, dto, req.user, files);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(":id")
  async remove(@Param("id", ParseIntPipe) id: number, @Req() req) {
    return this.service.deleteDocument(id, req.user);
  }
}
