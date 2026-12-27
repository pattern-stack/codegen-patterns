// The smoke's database (ACCESS-2c-2): Postgres itself, in this process (PGlite), in place of the scaffold's pool. So the
// check runs with no server and no container.
import { PGlite } from '@electric-sql/pglite';
import type { drizzle as drizzleOverPg } from 'drizzle-orm/node-postgres';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { relations, SCOPES } from './generated/relations';
import { defineSystem } from './generated/wiring';
import { scopedClient } from './shared/base-classes/scoped-client';

export function databaseSystem(_connectionString?: string) {
  const client = new PGlite();
  const db = drizzle({ client, relations });
  return defineSystem({
    name: 'database',
    uses: [],
    // The generated code is typed over the scaffold's driver. The two run the same statements.
    create: () => ({ db: scopedClient(db as unknown as ReturnType<typeof drizzleOverPg<typeof relations>>, SCOPES) }),
    start: async () => {
      await migrate(db, { migrationsFolder: './drizzle' });
    },
    stop: () => client.close(),
  });
}
