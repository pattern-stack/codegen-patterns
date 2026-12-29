/**
 * The drain's reads against a fake client: `select().from().where().orderBy().limit().offset().for()`, awaited.
 * `answer` gets each read as SQL, so a fake can tell the reads apart.
 */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

export interface OutboxRead {
  sql: string;
  params: unknown[];
  /** The tier the read asks for, or `null` when it names none. */
  tier: 'domain' | 'audit' | null;
  limit: number;
  offset: number;
}

export function outboxSelect(answer: (read: OutboxRead) => unknown[] | Promise<unknown[]>) {
  return () => {
    let where: SQL | undefined;
    let limit = 0;
    let offset = 0;
    const select = {
      from: () => select,
      where: (condition: SQL) => ((where = condition), select),
      orderBy: () => select,
      limit: (n: number) => ((limit = n), select),
      offset: (n: number) => ((offset = n), select),
      for: () => select,
      then: (resolve: (rows: unknown[]) => unknown, reject: (reason: unknown) => unknown) => {
        const { sql, params } = new PgDialect().sqlToQuery(where!);
        const tier = params.includes('domain') ? 'domain' : params.includes('audit') ? 'audit' : null;
        return Promise.resolve(answer({ sql, params, tier, limit, offset })).then(resolve, reject);
      },
    };
    return select;
  };
}
