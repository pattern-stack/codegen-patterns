
import {
  check,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql, type InferSelectModel } from 'drizzle-orm';

export const notices = pgTable(
  'notices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['info', 'alert'] }).notNull(),
    body: text('body').notNull(),
  },
  (tCols) => [
    // the target of a key in another table: (id, kind)
    unique('notices_id_kind_uniq').on(tCols.id, tCols.kind),
    check('notices_kind_in', sql`${tCols.kind} IN ('info', 'alert')`),
  ],
);

export type Notice = InferSelectModel<typeof notices>;
export type NoticeInsert = typeof notices.$inferInsert;
