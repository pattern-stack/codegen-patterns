
import {
  check,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql, type InferSelectModel } from 'drizzle-orm';

export const shipments = pgTable(
  'shipments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['air', 'sea'] }).notNull(),
    weight: integer('weight').notNull(),
  },
  (tCols) => [
    // the target of a key in another table: (id, kind)
    unique('shipments_id_kind_uniq').on(tCols.id, tCols.kind),
    check('shipments_kind_in', sql`${tCols.kind} IN ('air', 'sea')`),
  ],
);

export type Shipment = InferSelectModel<typeof shipments>;
export type ShipmentInsert = typeof shipments.$inferInsert;
