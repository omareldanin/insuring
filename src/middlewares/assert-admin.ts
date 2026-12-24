import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { PrismaService } from "src/prisma/prisma.service";

/**
 * Checks the database, not the token: an admin who was demoted, disabled or
 * deleted loses access at once even while the old token is still valid.
 */
export async function assertActiveAdmin(
  prisma: Pick<PrismaService, "user">,
  actor?: { id?: number },
  message = "Only admins can do this",
) {
  if (!actor || !Number.isSafeInteger(actor.id)) throw new UnauthorizedException();
  const user = await prisma.user.findUnique({
    where: { id: actor.id },
    select: { role: true, active: true, deleted: true },
  });
  if (!user || !user.active || user.deleted) throw new UnauthorizedException();
  if (user.role !== UserRole.ADMIN)
    throw new ForbiddenException({ message, code: "FORBIDDEN" });
}
