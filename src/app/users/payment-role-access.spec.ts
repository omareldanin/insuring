jest.mock("src/config", () => ({ env: { PASSWORD_SALT: "test-only" } }));
jest.mock("../auth/helper/sendMessages", () => ({
  sendWelcomeMessage: jest.fn(),
  sendOtpTemplate: jest.fn(),
}));
jest.mock("../notification/notification.service", () => ({
  NotificationService: class {},
}));
import { AuthService } from "../auth/auth.service";
import { UsersService } from "./users.service";

const account = (
  id: number,
  role: string,
  partnerId: number | null = null,
) => ({
  id,
  role,
  active: true,
  deleted: false,
  createdByPartnerId: partnerId,
});
function setup(current: ReturnType<typeof account>, target = current) {
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }) =>
        where.id === current.id ? current : target,
      ),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(async ({ data }) => ({ ...target, ...data })),
    },
    admin: { upsert: jest.fn() },
    partner: { upsert: jest.fn() },
    refreshSession: { deleteMany: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  return { prisma, users: new UsersService(prisma as any) };
}

describe("Account roles cannot bypass payment approval", () => {
  it.each(["ADMIN", "SALES"])(
    "rejects public signup for %s before writing or sending OTP",
    async (role) => {
      const { prisma } = setup(account(1, "CLIENT"));
      const auth = new AuthService(prisma as any, {} as any, {} as any);
      await expect(auth.signup({ role } as any)).rejects.toThrow(
        "administrator invitation",
      );
      expect(prisma.user.create).not.toHaveBeenCalled();
    },
  );
  it("checks current database role, not a stale admin claim, when creating accounts", async () => {
    const { users, prisma } = setup(account(1, "CLIENT"));
    await expect(
      users.createUser(
        { role: "ADMIN" } as any,
        { id: 1, role: "ADMIN" } as any,
      ),
    ).rejects.toThrow("cannot create");
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
  it("does not let a partner create an administrator", async () => {
    const { users } = setup(account(1, "PARTNER"));
    await expect(
      users.createUser({ role: "ADMIN" } as any, { id: 1 } as any),
    ).rejects.toThrow("cannot create");
  });
  it("rejects self-promotion through profile edits", async () => {
    const { users, prisma } = setup(account(1, "CLIENT"));
    await expect(
      users.updateUser(1, { role: "ADMIN" }, { id: 1 } as any),
    ).rejects.toThrow("Only administrators");
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
  it("rejects changing another admin's credentials without a role field", async () => {
    const { users, prisma } = setup(account(1, "CLIENT"), account(2, "ADMIN"));
    await expect(
      users.updateUser(2, { email: "takeover@example.invalid" }, {
        id: 1,
      } as any),
    ).rejects.toThrow("cannot edit");
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
  it("preserves partner edits for their managed clients, without role changes", async () => {
    const { users } = setup(account(1, "PARTNER"), account(2, "CLIENT", 1));
    await expect(
      users.updateUser(2, { name: "Updated" }, { id: 1 } as any),
    ).resolves.toMatchObject({ name: "Updated" });
    await expect(
      users.updateUser(2, { role: "ADMIN" }, { id: 1 } as any),
    ).rejects.toThrow("Only administrators");
  });
  it("allows a current administrator to change roles", async () => {
    const { users } = setup(account(1, "ADMIN"), account(2, "CLIENT"));
    await expect(
      users.updateUser(2, { role: "ADMIN" }, { id: 1 } as any),
    ).resolves.toMatchObject({ role: "ADMIN" });
  });
});
