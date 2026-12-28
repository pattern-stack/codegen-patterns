
import {
  boolean,
  check,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql, type InferSelectModel } from 'drizzle-orm';

export const totes = pgTable(
  'totes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['bin', 'loose'] }).notNull(),
    fragile: boolean('fragile').default(false),
  },
  (tCols) => [
    // the target of a key in another table: (id, kind)
    unique('totes_id_kind_uniq').on(tCols.id, tCols.kind),
    check('totes_kind_in', sql`${tCols.kind} IN ('bin', 'loose')`),
  ],
);

export type Tote = InferSelectModel<typeof totes>;
export type ToteInsert = typeof totes.$inferInsert;
