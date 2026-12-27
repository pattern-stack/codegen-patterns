# EAV Starter: Field Definition + Field Value

Two entities that give an app custom fields on top of its typed columns: fields synced from a CRM, metadata a user
defines, attributes an organization adds to an entity you already have.

## What ships here

- `field_definition.yaml`: one row per custom field, with its type, label and source.
- `field_value.yaml`: the current value of one field of one owner. `eav_value_table: true` makes that one row: the
  generator adds the unique over `(entity_type, entity_id, field_definition_id)` and the write that conflicts on it.

## How to use

1. Copy both YAMLs into your project's entities directory.
2. Change the `entity_type` choices in both to the entity types that take custom fields.
3. Set `eav: true` on each of those entities. Each is `pattern: Integrated` and has a `user_id`, because a value records
   who saved it.
4. Run `codegen entity new --all`, then make a migration.

Generated for you:

- `FieldValueService.upsertFieldsTransactional(entityType, entityId, userId, fields, tx?)` saves a bag of fields, and
  `findMergedByEntity(entityType, entityId)` reads it back as `{ key: value }`.
- On each `eav: true` entity, create and update write the row and its fields in one transaction, and
  `findByIdWithFields` / `listWithFields` read them together.

What is left to you: create the `field_definition` rows. A key with no definition is skipped.

A value table holds current values only. Keep history in a table of its own.

The full reference is "EAV dual-write" in `docs/CONSUMER-SETUP.md`.
