---
to: "<%= configPath %>"
inject: true
append: true
skip_if: "events:"
---

events:
  # ── Backend selection (core/extension model — see CLAUDE.md) ──
  # 'drizzle' is the production backend (transactional outbox). 'memory'
  # is the synchronous test backend. Future backends (e.g. 'redis',
  # 'nats') implement the same core IEventBus contract.
  backend: <%= backend %>

  # ── Multi-tenancy (EVT-6 / ADR-024) ──
  # When true an event says whose it is: the generated schema gains a
  # `tenant_id` column, a generated write names its row's tenant, and
  # `TypedEventBus.publish` throws `MissingTenantIdError` when nobody names
  # one. `entity new` refuses `false` once an entity is `tenant_scoped`.
  # Enabling post-install requires a reinstall
  # (`subsystem install events --force`) plus an Atlas migration.
  multi_tenant: <%= multiTenant %>

  # ── Backend-specific extensions (typed per backend) ──
  # Uncomment all three lines to opt in. (A key with only comments under it
  # parses as null, which the config schema rejects.)
  # extensions:
  #   drizzle:
  #     listen_notify: true        # Postgres LISTEN/NOTIFY wakes the outbox
  #                                # drainer the instant an event is published
  #                                # (in-tx pg_notify, delivered on commit),
  #                                # ALONGSIDE interval polling — polling stays
  #                                # the safety net. Sub-500ms drain vs ~1s poll.
  #                                # Off by default. REQUIRES a direct (or
  #                                # session-mode) connection — session-scoped
  #                                # LISTEN does NOT survive a transaction-mode
  #                                # pooler (PgBouncer pool_mode=transaction);
  #                                # behind one, the drainer degrades to polling.
