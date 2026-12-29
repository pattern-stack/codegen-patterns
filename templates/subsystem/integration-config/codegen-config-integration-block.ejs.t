---
to: "<%= configPath %>"
inject: true
append: true
skip_if: "integration:"
---

integration:
  # ── Backend selection (core/extension model — see CLAUDE.md) ──
  # 'drizzle' is the production backend (Postgres cursor store +
  # integration_runs / integration_run_items audit log). 'memory' is the in-process
  # test backend (MemoryCursorStore + MemoryRunRecorder).
  backend: <%= backend %>

  # ── Multi-tenancy (SYNC-6 / ADR-008) ──
  # A tenantId that is given is always used (null: rows with none), and all three
  # integration tables have tenant_id either way. When true, a call that names no
  # tenant throws `MissingTenantIdError`: at `execute(...)`, and in the Drizzle
  # backends and the memory run list.
  # An app with an entity that belongs to a tenant has it on (generation refuses it
  # off). Turned on later, set tenant_id on the integration_subscriptions rows
  # there are: a run reads only its own tenant's cursor.
  multi_tenant: <%= multiTenant %>

  # ── Default-differ tuning (DIFFER-UNIGNORE) ──
  # Threaded into the `DeepEqualDiffer` bound to INTEGRATION_FIELD_DIFFER.
  # Off-by-default — omit the whole `differ:` block for the historical
  # behaviour (the built-in ignore list, unchanged). A feature module that
  # binds its own `IFieldDiffer<T>` overrides this entirely.
  #
  # differ:
  #   # Extra field names to ALSO ignore (merged with the defaults).
  #   ignore: [internalSeq]
  #   # Default-ignored field names to RE-INCLUDE as domain data. The canonical
  #   # case: an entity with `softDelete: false` whose `deletedAt` carries a
  #   # vendor-observed retraction tombstone ON the canonical record. Without
  #   # this the tombstone overlay diffs to 'noop', the upsert is skipped, and
  #   # `deleted_at` never lands. `unignore` is subtracted after `ignore`, so it
  #   # wins on a field listed in both.
  #   unignore: [deletedAt]
