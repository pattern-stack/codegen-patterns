/**
 * The Nest half of `database-steps.ts` (DATABASE-1): once the app has booted it asks whether its database is the one it was
 * generated for, and logs what is missing. It is never awaited: a boot is neither delayed nor failed by it.
 *
 * The generated modules barrel lists it beside `KnownErrorsModule`, so an app gets it by regenerating. A worker that
 * boots the same modules asks too.
 */
import { Inject, Module, Optional, type DynamicModule, type OnApplicationBootstrap } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { DRIZZLE } from './constants/tokens';
import { reportDatabaseGaps, type DatabaseCheck } from './database-steps';
import { useNestLogger } from './nest-logger';
import type { DrizzleClient } from './types/drizzle';

const DATABASE_CHECKS = Symbol('DATABASE_CHECKS');

@Module({})
export class DatabaseStepsModule implements OnApplicationBootstrap {
  constructor(
    // Optional: an app that composes the generated modules without a database (a test) still boots.
    @Optional() @Inject(DRIZZLE) private readonly db: DrizzleClient | undefined,
    @Inject(DATABASE_CHECKS) private readonly checks: readonly DatabaseCheck[],
  ) {}

  static forRoot(checks: readonly DatabaseCheck[]): DynamicModule {
    useNestLogger();
    return { module: DatabaseStepsModule, providers: [{ provide: DATABASE_CHECKS, useValue: checks }] };
  }

  onApplicationBootstrap(): void {
    const { db } = this;
    if (db === undefined) return;
    void reportDatabaseGaps(async (text) => (await db.execute<Record<string, unknown>>(sql.raw(text))).rows, this.checks);
  }
}
