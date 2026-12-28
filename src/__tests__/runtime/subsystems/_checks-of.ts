import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';

/** A table's CHECKs by name, each as Postgres is given it. */
export const checksOf = (table: PgTable): Record<string, string> =>
  Object.fromEntries(getTableConfig(table).checks.map((c) => [c.name, new PgDialect().sqlToQuery(c.value).sql]));
