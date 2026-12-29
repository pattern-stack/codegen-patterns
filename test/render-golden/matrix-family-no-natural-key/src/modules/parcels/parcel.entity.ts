
import {
  check,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql, type InferSelectModel } from 'drizzle-orm';

export const parcels = pgTable(
  'parcels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['crate', 'loose'] }).notNull(),
    weight: integer('weight').notNull(),
  },
  (tCols) => [
    // the target of a key in another table: (id, kind)
    unique('parcels_id_kind_uniq').on(tCols.id, tCols.kind),
    check('parcels_kind_in', sql`${tCols.kind} IN ('crate', 'loose')`),
  ],
);

export type Parcel = InferSelectModel<typeof parcels>;
export type ParcelInsert = typeof parcels.$inferInsert;
