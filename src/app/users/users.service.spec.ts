jest.mock("src/config", () => ({ env: { PASSWORD_SALT: "test-only" } }));
jest.mock("bcrypt", () => ({ hash: jest.fn(async () => "hashed") }));
jest.mock("../auth/helper/sendMessages", () => ({
  sendWelcomeMessage: jest.fn(),
}));
import { BadRequestException } from "@nestjs/common";
import { sendWelcomeMessage } from "../auth/helper/sendMessages";
import { UsersService } from "./users.service";

type Row = Record<string, any>;

function db(rows: Row[]) {
  const users: Row[] = rows.map((r) => ({
    active: true,
    deleted: false,
    createdByPartnerId: null,
    phone: "",
    email: "",
    ...r,
  }));
  const prisma: Row = {
    user: {
      findUnique: jest.fn(async ({ where }) =>
        users.find((u) => (where.id ? u.id === where.id : u.phone === where.phone)) ?? null,
      ),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      groupBy: jest.fn(async () => [{ role: "CLIENT", _count: { _all: 2 } }]),
      create: jest.fn(async ({ data }) => ({ id: 99, ...data })),
      update: jest.fn(async ({ where, data }) => {
        const u = users.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return u;
      }),
    },
    admin: { upsert: jest.fn() },
    partner: { upsert: jest.fn() },
    refreshSession: { deleteMany: jest.fn(() => "signout") },
  };
  prisma.$transaction = jest.fn(async (arg: any) =>
    typeof arg === "function" ? arg(prisma) : Promise.all(arg),
  );
  return { prisma, users, service: new UsersService(prisma as any) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const res = (e as BadRequestException).getResponse() as any;
    return res.code ?? res.message;
  }
  return "ok";
};

describe("Users list scope", () => {
  it("does not let app clients or sales list users", async () => {
    for (const role of ["CLIENT", "SALES"]) {
      const { service } = db([{ id: 1, role }]);
      expect(await code(service.getAllUser({}, { id: 1 } as any))).toBe(
        "You cannot list users",
      );
    }
  });

  it("limits a partner to its own clients and sales people", async () => {
    const { service, prisma } = db([{ id: 5, role: "PARTNER" }]);
    await service.getAllUser({ role: "ADMIN", partnerId: "9", status: "deleted" }, { id: 5 } as any);
    const where = prisma.user.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      deleted: false,
      createdByPartnerId: 5,
      role: { in: ["CLIENT", "SALES"] },
    });
  });

  it("searches name, phone and e-mail and returns role counts", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }]);
    const res = await service.getAllUser({ search: "ahmed", role: "PARTNER", size: "5000" }, { id: 1 } as any);
    const args = prisma.user.findMany.mock.calls[0][0];
    expect(args.take).toBe(1000);
    expect(args.where.AND[0].OR).toHaveLength(3);
    expect(args.where.AND[1]).toEqual({ role: "PARTNER" });
    expect(res.roleCounts).toEqual({ CLIENT: 2 });
  });

  it("ignores an unknown role instead of failing", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }]);
    await service.getAllUser({ role: "VENDOR" }, { id: 1 } as any);
    expect(prisma.user.findMany.mock.calls[0][0].where.AND).toBeUndefined();
  });
});

describe("Deleting and restoring users", () => {
  it("does not let a client delete anyone", async () => {
    const { service, prisma } = db([{ id: 1, role: "CLIENT" }, { id: 2, role: "ADMIN" }]);
    expect(await code(service.deleteUser(2, { id: 1 } as any))).toBe(
      "You cannot delete this account",
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("soft-deletes and signs the account out", async () => {
    const { service, users, prisma } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT" }]);
    await service.deleteUser(2, { id: 1 } as any);
    expect(users[1]).toMatchObject({ deleted: true, active: false });
    expect(prisma.refreshSession.deleteMany).toHaveBeenCalledWith({ where: { userId: 2 } });
  });

  it("does not let an admin delete their own account", async () => {
    const { service } = db([{ id: 1, role: "ADMIN" }]);
    expect(await code(service.deleteUser(1, { id: 1 } as any))).toBe("SELF_DELETE");
  });

  it("lets a partner delete only its own clients", async () => {
    const { service } = db([
      { id: 5, role: "PARTNER" },
      { id: 6, role: "CLIENT", createdByPartnerId: 5 },
      { id: 7, role: "CLIENT", createdByPartnerId: 8 },
    ]);
    expect(await code(service.deleteUser(6, { id: 5 } as any))).toBe("ok");
    expect(await code(service.deleteUser(7, { id: 5 } as any))).toBe(
      "You cannot delete this account",
    );
  });

  it("restores a deleted account (admins only)", async () => {
    const { service, users } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT", deleted: true, active: false }]);
    await service.restoreUser(2, { id: 1 } as any);
    expect(users[1]).toMatchObject({ deleted: false, active: true });
  });
});

describe("Editing users", () => {
  it("accepts a date-only birth date from the form", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT" }]);
    await service.updateUser(2, { birthDate: "1998-04-12" }, { id: 1 } as any);
    expect(prisma.user.update.mock.calls[0][0].data.birthDate).toEqual(new Date("1998-04-12"));
    expect(await code(service.updateUser(2, { birthDate: "2999-01-01" }, { id: 1 } as any))).toBe(
      "BIRTH_DATE_INVALID",
    );
  });

  it("rejects an e-mail another account uses", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT" }]);
    prisma.user.findFirst.mockResolvedValueOnce({ id: 3, phone: "x", email: "a@b.co", deleted: false });
    expect(await code(service.updateUser(2, { email: "A@B.co" }, { id: 1 } as any))).toBe("EMAIL_TAKEN");
  });

  it("stops an admin locking themselves out", async () => {
    const { service } = db([{ id: 1, role: "ADMIN" }]);
    expect(await code(service.updateUser(1, { role: "CLIENT" }, { id: 1 } as any))).toBe("SELF_ROLE");
    expect(await code(service.updateUser(1, { active: false }, { id: 1 } as any))).toBe("SELF_DISABLE");
  });

  it("creates the partner row when a client becomes a partner, and signs out a disabled account", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT" }]);
    await service.updateUser(2, { role: "PARTNER", active: false }, { id: 1 } as any);
    expect(prisma.partner.upsert).toHaveBeenCalledWith({ where: { id: 2 }, create: { id: 2 }, update: {} });
    expect(prisma.refreshSession.deleteMany).toHaveBeenCalledWith({ where: { userId: 2 } });
  });

  it("does not edit deleted accounts", async () => {
    const { service } = db([{ id: 1, role: "ADMIN" }, { id: 2, role: "CLIENT", deleted: true }]);
    expect(await code(service.updateUser(2, { name: "x" }, { id: 1 } as any))).toBe("USER_DELETED");
  });
});

describe("Creating users", () => {
  const dto = {
    phone: "01000000000",
    name: "Omar",
    email: "Omar@Example.com",
    role: "CLIENT",
    gender: "male",
    birthDate: "1998-04-12",
    password: "secret123",
  } as any;

  it("stores the e-mail in lower case and still saves when WhatsApp fails", async () => {
    (sendWelcomeMessage as jest.Mock).mockRejectedValueOnce(new Error("WhatsApp down"));
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }]);
    const user = await service.createUser(dto, { id: 1 } as any);
    expect(prisma.user.create.mock.calls[0][0].data.email).toBe("omar@example.com");
    expect(user.welcomeSent).toBe(false);
  });

  it("says when the phone belongs to a deleted account", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }]);
    prisma.user.findFirst.mockResolvedValueOnce({ id: 4, phone: dto.phone, email: "z@z.z", deleted: true });
    expect(await code(service.createUser(dto, { id: 1 } as any))).toBe("PHONE_TAKEN_DELETED");
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it("creates the admin row with a new admin", async () => {
    const { service, prisma } = db([{ id: 1, role: "ADMIN" }]);
    await service.createUser({ ...dto, role: "ADMIN" }, { id: 1 } as any);
    expect(prisma.admin.upsert).toHaveBeenCalled();
  });
});
