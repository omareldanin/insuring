import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma, UserRole } from "@prisma/client";
import * as bcrypt from "bcrypt";
import { env } from "src/config";
import { PrismaService } from "src/prisma/prisma.service";
import { userSelect } from "./user.response";
import { CreateUserDto, UpdateUserDto } from "./user.dto";
import { LoggedInUserType } from "../auth/auth.dto";
import { sendWelcomeMessage } from "../auth/helper/sendMessages";

/** List and detail rows: the profile fields plus the partner (showroom) the account belongs to. */
const listSelect = {
  ...userSelect,
  createdByPartnerId: true,
  createdByPartner: { select: { user: { select: { id: true, name: true } } } },
} satisfies Prisma.UserSelect;

const ROLES = Object.values(UserRole) as string[];
const MANAGED_ROLES: UserRole[] = [UserRole.CLIENT, UserRole.SALES];

type Actor = {
  id: number;
  role: UserRole;
  createdByPartnerId: number | null;
};

type Target = {
  id: number;
  role: UserRole;
  createdByPartnerId: number | null;
};

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(private prisma: PrismaService) {}

  private async currentActor(actor: LoggedInUserType) {
    if (!actor || !Number.isSafeInteger(actor.id))
      throw new UnauthorizedException();
    const current = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: {
        id: true,
        role: true,
        active: true,
        deleted: true,
        createdByPartnerId: true,
      },
    });
    if (!current || !current.active || current.deleted)
      throw new UnauthorizedException();
    return current;
  }

  /** Admins manage everyone; a partner manages the clients and sales people it created. */
  private manages(actor: Actor, target: Target) {
    if (actor.role === UserRole.ADMIN) return true;
    return (
      actor.role === UserRole.PARTNER &&
      target.createdByPartnerId === actor.id &&
      MANAGED_ROLES.includes(target.role)
    );
  }

  private static id(value: number) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new BadRequestException("Invalid user id");
    return id;
  }

  private static birthDate(value?: string) {
    if (value === undefined || value === "") return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || date > new Date())
      throw new BadRequestException({
        message: "تاريخ الميلاد غير صالح",
        code: "BIRTH_DATE_INVALID",
      });
    return date;
  }

  /** Phone and e-mail must be unique, including accounts that were deleted. */
  private async assertUnique(
    data: { phone?: string; email?: string },
    exceptId?: number,
  ) {
    const or: Prisma.UserWhereInput[] = [];
    if (data.phone) or.push({ phone: data.phone });
    if (data.email)
      or.push({ email: { equals: data.email, mode: "insensitive" } });
    if (!or.length) return;
    const taken = await this.prisma.user.findFirst({
      where: { OR: or, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
      select: { id: true, phone: true, email: true, deleted: true },
    });
    if (!taken) return;
    const phone = !!data.phone && taken.phone === data.phone;
    throw new BadRequestException({
      message: phone ? "رقم الهاتف موجود مسبقا" : "البريد الالكتروني موجود مسبقا",
      code: `${phone ? "PHONE" : "EMAIL"}_TAKEN${taken.deleted ? "_DELETED" : ""}`,
      userId: taken.deleted ? taken.id : undefined,
    });
  }

  /** Admin and Partner rows go with the role (partners own the users they create). */
  private async syncRoleRows(
    tx: Prisma.TransactionClient,
    id: number,
    role: UserRole,
  ) {
    if (role === UserRole.ADMIN)
      await tx.admin.upsert({ where: { id }, create: { id }, update: {} });
    if (role === UserRole.PARTNER)
      await tx.partner.upsert({ where: { id }, create: { id }, update: {} });
  }

  async createUser(dto: CreateUserDto, loggedInUser: LoggedInUserType) {
    const actor = await this.currentActor(loggedInUser);
    const allowed =
      actor.role === UserRole.ADMIN ||
      (actor.role === UserRole.PARTNER &&
        MANAGED_ROLES.includes(dto.role as UserRole)) ||
      (actor.role === UserRole.SALES && dto.role === UserRole.CLIENT);
    if (!allowed)
      throw new ForbiddenException(
        "You cannot create an account with this role",
      );

    const email = dto.email.trim().toLowerCase();
    await this.assertUnique({ phone: dto.phone, email });
    const birthDate = UsersService.birthDate(dto.birthDate);

    const hashedPassword = await bcrypt.hash(
      dto.password + env.PASSWORD_SALT,
      12,
    );

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          phone: dto.phone,
          password: hashedPassword,
          name: dto.name,
          avatar: dto.avatar,
          role: dto.role,
          birthDate,
          verified: true,
          email,
          gender: dto.gender,
          createdByPartnerId:
            actor.role === UserRole.PARTNER
              ? actor.id
              : actor.role === UserRole.SALES
                ? actor.createdByPartnerId
                : undefined,
        },
        select: listSelect,
      });
      await this.syncRoleRows(tx, created.id, dto.role);
      return created;
    });

    // The account exists either way; a WhatsApp failure must not look like a failed save.
    let welcomeSent = false;
    if (actor.role === UserRole.PARTNER || actor.role === UserRole.ADMIN) {
      try {
        await sendWelcomeMessage(user.phone, user.phone, dto.password);
        welcomeSent = true;
      } catch (error) {
        this.logger.warn(
          `Welcome message to user ${user.id} failed: ${(error as Error).message}`,
        );
      }
    }

    return { ...user, welcomeSent };
  }

  async findOne(params: {
    phone?: string | undefined;
    id?: number | undefined;
  }): Promise<
    | Prisma.UserGetPayload<{
        select: typeof userSelect;
      }>
    | undefined
  > {
    return await this.prisma.user.findFirst({
      where: params.id
        ? {
            id: params.id,
          }
        : {
            phone: params.phone,
          },
      select: userSelect,
    });
  }

  async getProfile(id: number) {
    const user = await this.prisma.user.findUnique({
      where: {
        id: +id,
      },
      select: userSelect,
    });

    return { result: user };
  }

  async getAllUser(
    filters: {
      role?: string;
      page?: number | string;
      size?: number | string;
      phone?: string;
      name?: string;
      search?: string;
      status?: string;
      partnerId?: string;
    },
    loggedInUser: LoggedInUserType,
  ) {
    const actor = await this.currentActor(loggedInUser);
    if (actor.role !== UserRole.ADMIN && actor.role !== UserRole.PARTNER)
      throw new ForbiddenException("You cannot list users");
    const admin = actor.role === UserRole.ADMIN;

    const page = Math.max(1, Math.floor(+filters.page || 1));
    const pageSize = Math.min(1000, Math.max(1, Math.floor(+filters.size || 10)));

    const visibleRoles = admin ? undefined : MANAGED_ROLES;
    const status = filters.status;
    const state: Prisma.UserWhereInput =
      status === "deleted" && admin
        ? { deleted: true }
        : status === "disabled"
          ? { deleted: false, active: false }
          : status === "active"
            ? { deleted: false, active: true }
            : { deleted: false };

    const text = (filters.search ?? "").trim().slice(0, 100);
    const name = (filters.name ?? "").trim().slice(0, 100);
    const phone = (filters.phone ?? "").trim().slice(0, 20);
    const partnerId = Number(filters.partnerId);

    // Everything but the role filter: the role counts use it too.
    const base: Prisma.UserWhereInput = {
      ...state,
      ...(visibleRoles ? { role: { in: visibleRoles } } : {}),
      ...(admin
        ? Number.isSafeInteger(partnerId) && partnerId > 0
          ? { createdByPartnerId: partnerId }
          : {}
        : { createdByPartnerId: actor.id }),
      ...(name ? { name: { contains: name, mode: "insensitive" } } : {}),
      ...(phone ? { phone: { contains: phone } } : {}),
      ...(text
        ? {
            OR: [
              { name: { contains: text, mode: "insensitive" } },
              { phone: { contains: text } },
              { email: { contains: text, mode: "insensitive" } },
              ...(/^\d+$/.test(text) && text.length < 10 ? [{ id: Number(text) }] : []),
            ],
          }
        : {}),
    };

    const role =
      filters.role && ROLES.includes(filters.role) &&
      (!visibleRoles || visibleRoles.includes(filters.role as UserRole))
        ? (filters.role as UserRole)
        : undefined;
    const where: Prisma.UserWhereInput = role
      ? { AND: [base, { role }] }
      : base;

    const [results, total, byRole] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: listSelect,
        orderBy: { id: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.user.count({ where }),
      this.prisma.user.groupBy({
        by: ["role"],
        where: base,
        _count: { _all: true },
      }),
    ]);

    return {
      count: total,
      page,
      totalPages: Math.ceil(total / pageSize),
      results,
      roleCounts: Object.fromEntries(
        byRole.map((r) => [r.role, r._count._all]),
      ),
    };
  }

  /** Removes the account from lists and signs it out; policies and payments stay. */
  async deleteUser(id: number, loggedInUser: LoggedInUserType) {
    const actor = await this.currentActor(loggedInUser);
    const userId = UsersService.id(id);
    if (userId === actor.id)
      throw new BadRequestException({
        message: "You cannot delete your own account",
        code: "SELF_DELETE",
      });

    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, createdByPartnerId: true, deleted: true },
    });
    if (!target || target.deleted) throw new NotFoundException("user not found");
    if (!this.manages(actor, target))
      throw new ForbiddenException("You cannot delete this account");

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { deleted: true, deletedAt: new Date(), active: false },
      }),
      this.prisma.refreshSession.deleteMany({ where: { userId } }),
    ]);

    return { message: "success" };
  }

  async restoreUser(id: number, loggedInUser: LoggedInUserType) {
    const actor = await this.currentActor(loggedInUser);
    if (actor.role !== UserRole.ADMIN)
      throw new ForbiddenException("Only administrators can restore accounts");
    const userId = UsersService.id(id);
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, deleted: true },
    });
    if (!target) throw new NotFoundException("user not found");
    if (!target.deleted) return { message: "success" };

    await this.prisma.user.update({
      where: { id: userId },
      data: { deleted: false, deletedAt: null, active: true },
    });
    return { message: "success" };
  }

  async getUserByID(userID: number, loggedInUser: LoggedInUserType) {
    const actor = await this.currentActor(loggedInUser);
    const id = UsersService.id(userID);
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...listSelect,
        _count: { select: { insuranceDocuments: true } },
      },
    });
    if (!user) throw new NotFoundException("user not found");
    if (actor.id !== id && !this.manages(actor, user))
      throw new ForbiddenException("You cannot view this account");
    return user;
  }

  async updateUser(
    id: number,
    data: UpdateUserDto,
    loggedInUser: LoggedInUserType,
  ) {
    const actor = await this.currentActor(loggedInUser);
    const checkUser = await this.prisma.user.findUnique({
      where: {
        id: id,
      },
      select: {
        id: true,
        role: true,
        createdByPartnerId: true,
        deleted: true,
      },
    });

    if (!checkUser) {
      throw new NotFoundException("user not found");
    }

    const ownAccount = actor.id === id;
    if (actor.role !== UserRole.ADMIN) {
      const managedAccount = this.manages(actor, checkUser);
      if (!ownAccount && !managedAccount)
        throw new ForbiddenException("You cannot edit this account");
      if (data.role !== undefined && data.role !== checkUser.role) {
        throw new ForbiddenException(
          "Only administrators can change account roles",
        );
      }
    }

    if (checkUser.deleted)
      throw new BadRequestException({
        message: "This account was deleted; restore it first",
        code: "USER_DELETED",
      });

    if (ownAccount && data.role !== undefined && data.role !== checkUser.role)
      throw new BadRequestException({
        message: "You cannot change your own role",
        code: "SELF_ROLE",
      });
    if (ownAccount && data.active === false)
      throw new BadRequestException({
        message: "You cannot disable your own account",
        code: "SELF_DISABLE",
      });

    const email = data.email?.trim().toLowerCase();
    if (data.phone) {
      const existing = await this.prisma.user.findUnique({
        where: { phone: data.phone },
      });

      if (existing && +existing.id !== id)
        throw new BadRequestException({
          message: "رقم الهاتف موجود مسبقا",
          code: existing.deleted ? "PHONE_TAKEN_DELETED" : "PHONE_TAKEN",
        });
    }
    if (email) await this.assertUnique({ email }, id);
    const birthDate = UsersService.birthDate(data.birthDate);

    let hashedPassword: string | undefined = undefined;

    if (data.password) {
      hashedPassword = await bcrypt.hash(data.password + env.PASSWORD_SALT, 12);
    }

    const roleChanged = data.role !== undefined && data.role !== checkUser.role;
    // Signing out: a disabled account, or a password reset by someone else.
    const signOut = !ownAccount && (data.active === false || !!hashedPassword);

    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: {
          id: id,
        },
        data: {
          phone: data.phone,
          password: hashedPassword,
          name: data.name,
          avatar: data.avatar,
          role: data.role,
          birthDate,
          email,
          gender: data.gender,
          active: data.active,
        },
        select: listSelect,
      });
      if (roleChanged) await this.syncRoleRows(tx, id, data.role!);
      if (signOut) await tx.refreshSession.deleteMany({ where: { userId: id } });
      return user;
    });
  }
}
