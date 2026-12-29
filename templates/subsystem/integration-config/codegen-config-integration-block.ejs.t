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

  # ── One run at a time ──
  # A subscription's run keeps other starts out. One whose source has given
  # nothing for this many minutes loses its place, and the next start takes over.
  #
  # silent_source_minutes: 15
