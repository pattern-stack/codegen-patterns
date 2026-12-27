
import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { type InferSelectModel } from 'drizzle-orm';

export const field_values = pgTable(
  'field_values',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    fieldDefinitionId: uuid('field_definition_id').notNull(),
    userId: uuid('user_id').notNull(),
    value: jsonb('value').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (tCols) => [
    // eav_value_table: one current value per owner and field — ON CONFLICT target for upsertCurrentValues
    uniqueIndex('uq_field_values_current_value').on(tCols.entityType, tCols.entityId, tCols.fieldDefinitionId),
  ],
);

export type FieldValue = InferSelectModel<typeof field_values>;
export type FieldValueInsert = typeof field_values.$inferInsert;
