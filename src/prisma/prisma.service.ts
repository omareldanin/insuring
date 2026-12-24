import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor(
    @Optional()
    @Inject('PRISMA_CLIENT_OPTIONS')
    options: Prisma.PrismaClientOptions = {},
  ) {
    // Company payment keys never leave the database by accident (includes, API responses).
    // Code that needs them selects them explicitly.
    super({
      ...options,
      omit: {
        ...options.omit,
        insuranceCompany: { upgSecretKey: true, upgNotificationKey: true },
      },
    });
  }

  async onModuleInit() {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    await this.$connect();
  }
}
