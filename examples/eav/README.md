# EAV Starter: Field Definition + Field Value

**`eav:` is removed in the next release.** Start a new app from `examples/custom-fields/`.

Two entities that give an app custom fields on top of its typed columns: fields synced from a CRM, metadata a user
defines, attributes an organization adds to an entity you already have.

## What ships here

- `field_definition.yaml`: one row per custom field, with its type, label and source.
- `field_value.yaml`: the current value of one field of one owner. `eav_value_table: true` makes that one row: the
  generator adds the unique over `(entity_type, entity_id, field_definition_id)` and the write that conflicts on it.

## How to use

1. Copy both YAMLs into your project's entities directory. **If your app has no tenants, delete `tenant_scoped: true` from
   both files now.** With it, creating or listing definitions is a 400 ("this needs a workspace"), and saving a custom
   field fails. Without it, everybody who can reach the app reads, changes and deletes everybody's definitions: one set, shared by all.
2. Change the `entity_type` choices in both to the entity types that take custom fields.
3. Set `eav: true` on each of those entities. Each is `pattern: Integrated` and has a `user_id`, because a value records
   who saved it.
4. Leave `field_value.yaml` closed (`api: false` and `generate: { commands: false }`). A value doesn't say which
   user it belongs to, so its own routes, commands or feed would give a user's away to the whole tenant, and in an app without tenants
   to everybody. If your custom fields belong to a tenant and to no user, `tenant_scoped: true` is enough and you can delete the two
   lines. If they belong to nobody, you don't need them either.
5. With tenants, keep `tenant_scoped: true` in both files: each tenant defines its own fields, and sees and changes no other
   tenant's, and a value can only name a definition of its own tenant. On tables that have rows already, add the new columns without NOT NULL, fill
   them, then migrate the rest: a migration that leaves a row without its tenant stops. If all tenants are meant to share one set, write
   `generate: { writes: false }` in place of `tenant_scoped` in `field_definition.yaml`, and leave `field_value.yaml` as it is. Then no route, procedure, tool or command changes the definitions, and every tenant still reads all of them.
6. Run `codegen entity new --all`, then make a migration.

Generated for you:

- `FieldValueService.upsertFieldsTransactional(entityType, entityId, userId, fields, tx?)` saves a bag of fields, and
  `findMergedByEntity(entityType, entityId)` reads it back as `{ key: value }`.
- On each `eav: true` entity, create and update write the row and its fields in one transaction, and
  `findByIdWithFields` / `listWithFields` read them together.

What is left to you:

- **Create the `field_definition` rows,** each tenant its own. A key with no definition in the caller's tenant is skipped.
- **A route that writes custom fields.** `GET /<entity>/:id/with-fields` reads them, and nothing generated writes them over the network: a
  create or update body has no `fields`, so a request that sends one is refused with a 400 that names it. Write a route of your own that reads
  the entity through its own service, then saves:

  ```ts
  const row = await this.accounts.get(id); // read as whoever is asking: a row they can't see is a 404
  await this.values.upsertFieldsTransactional('account', row.id, row.userId, fields);
  ```

  Never call `upsertFieldsTransactional` with an id the app hasn't read for this caller: it asks for `field_value.create` and
  `field_value.update` and nothing about the row, so it saves onto another tenant's or another person's. It records no `updated` event, and the entity's `updated_at` doesn't move.

A value table holds current values only. Keep history in a table of its own.

The full reference is "EAV dual-write" in `docs/CONSUMER-SETUP.md`.
