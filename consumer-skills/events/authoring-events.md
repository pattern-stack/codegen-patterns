<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Authoring Events

How to declare an event in YAML, what each field means, what gets generated, and when to reach for the `audit` tier. Read the `events` `SKILL.md` first for the outbox/direction mental model. For publishing and subscribing, see `typed-bus-and-outbox.md`.

## One YAML file per event

Events live in `events/` at your repo root, sibling to `entities/`. One file per type; the filename matches the `type` field (snake_case).

```yaml
# events/contact_created.yaml
type: contact_created
direction: change
aggregate: contact          # must match an entity name
version: 1
payload:
  contact_id: { type: uuid }
  account_id: { type: uuid, nullable: true }
  created_by: { type: uuid }
```

```yaml
# events/stripe_payment_received.yaml
type: stripe_payment_received
direction: inbound
source: stripe              # inbound: logical origin
version: 1
description: Stripe charge.succeeded webhook, post-signature-verification.
payload:
  event_id:     { type: string, description: "Stripe event id (evt_...)" }
  customer_id:  { type: string }
  amount_cents: { type: number }
  currency:     { type: string }
  received_at:  { type: datetime }
retry:
  attempts: 5
  backoff: exponential
```

```yaml
# events/webhook_outbound_contact_sync.yaml
type: webhook_outbound_contact_sync
direction: outbound
destination: crm            # outbound: logical target
aggregate: contact
payload:
  contact_id:  { type: uuid }
  operation:   { type: string }   # "create" | "update" | "delete"
  occurred_at: { type: datetime }
```

After editing any `events/*.yaml`, re-run codegen (e.g. `codegen entity new --all`) to regenerate the typed artifacts.

## Field reference

| Field | Required | Notes |
|---|---|---|
| `type` | yes | Unique snake_case business key; matches the filename. Becomes the discriminator and the `publish<T>()` key. |
| `direction` | for `tier: domain` | `inbound \| change \| outbound`. Drives the default pool. **Omit for `tier: audit`.** |
| `tier` | no | `domain` (default) or `audit`. Audit events are outbox-only and never spawn jobs — see below. |
| `aggregate` | for `change` | The owning entity name. Required for `change` events; optional elsewhere. Lets you query/replay events for a given entity id. |
| `source` | inbound only | Logical origin ("stripe", "email"). |
| `destination` | outbound only | Logical target ("crm", "slack"). |
| `payload` | yes | Map of snake_case keys → field specs. Keys become camelCase TS props. |
| `pool` | no | Override the direction's default pool. Only valid within the same category (a `change` event can't opt into `events_inbound`). User pools are never valid. Rarely needed — if you reach for it, revisit the direction. **Must be omitted for `tier: audit`.** |
| `retry` | no | `{ attempts, backoff }`; hints surfaced to the bus. |
| `schedule` | no | `{ every, align?, catchUp?, maxCatchUpSlots? }` — the platform emits this event on a cadence (ADR-039). `every` is a duration (`'1h'`/`'30m'`/`'15s'`/`'500ms'`/`'1d'`) or raw ms. **Domain-tier only.** See §Scheduled events. |
| `version` | no | Integer, defaults to 1. Stamped on every publish; multi-version coexistence is not exercised yet. |

### Payload field types

`uuid | string | number | boolean | date | datetime | json | array`.

- `nullable: true` makes the TS prop `T | null`.
- `date` is a day, the text `2027-03-12` (`string`); `datetime` is a moment (`Date`). A subscriber on the Drizzle or Redis bus gets a `datetime` as text, whatever its type says.
- `array` requires an `items:` scalar type (`items: uuid | string | number | boolean | date | datetime`) and emits `T[]` + `z.array(T)`.
- `json` means an arbitrary JSON object (`Record<string, unknown>`). **Do not use `json` for array-shaped data** — Zod will reject it at the publish boundary.

### Default pool from direction (domain tier)

| direction | default pool |
|---|---|
| `inbound` | `events_inbound` |
| `change` | `events_change` |
| `outbound` | `events_outbound` |

## Tier: domain vs. audit

`tier` classifies the *kind* of fact and controls whether a job can be bound to the event.

| tier | direction | pool | can a job trigger on it? |
|---|---|---|---|
| `domain` (default) | required | from direction | yes |
| `audit` | omitted | null | no — codegen rejects it |

Use `audit` for high-volume **observational** events that should exist in the outbox (so you can query/replay them) but must never spawn downstream work. The motivating case: a polling CRM sync emitting one "I scanned this row" event per record would otherwise queue thousands of inert bridge jobs per run.

```yaml
# events/crm_sync_completed.yaml
type: crm_sync_completed
tier: audit                  # outbox-only; not bridge-eligible
aggregate: integration       # still scoped for query-by-id
version: 1
description: A CRM sync run finished. Observational — no domain state changed.
payload:
  integration_id: { type: uuid }
  provider:       { type: string }
  counts:         { type: json }
  duration_ms:    { type: number }
```

For an `audit` event the generated registry entry has `pool: null` and `direction: null`; both columns land NULL. In-process subscribers (`subscribe(...)`) may still listen to audit events — only the bridge refuses to bind jobs to them.

**The discipline:** if a well-behaved consumer would write another row or enqueue work, it is a `domain` event; if it would only bump a counter or update a dashboard, it is `audit`.

Codegen hard-errors on misuse:
- `tier: audit` with a `pool` → error naming the event.
- `tier: audit` with a `direction` → error naming the event.
- A job whose `jobTriggers(...)` points at an audit event → `AuditEventTriggerError`. Use a domain event or remove the trigger.

## Scheduled events (time as an event source)

Add a `schedule:` block and the platform emits this event on a cadence — you react with the **same** tiers you use for any event (a `subscribe(...)` or a `jobTriggers(...)`). There is no separate "cron handler" or schedule decorator; time is just a third way an event gets produced.

```yaml
# definitions/events/messaging/reconcile_due.yaml
type: reconcile_due
direction: inbound            # scheduled events are domain-tier; route by direction
schedule:
  every: 1h                   # '1h' | '30m' | '15s' | '500ms' | '1d' | raw ms
  align: true                 # epoch-anchored boundaries (fires at :00) — default
  # catchUp: false            # down across N slots → run ONCE on recovery (default)
  # maxCatchUpSlots: 1000     # bound when catchUp: true
payload: {}                   # scheduled events are payload-free facts
```

```ts
// React via Tier 3 (bridge) — the cadence is on the event, the reaction on the job.
export const reconcilePoll = defineJob({ key: 'reconcile-poll', /* input, output, limits, steps on limiter 'batch' */ });
export const reconcilePollTriggers = jobTriggers('reconcile-poll', [
  { event: 'reconcile_due', map: () => ({ provider: 'slack', windowHours: 24 }) },
]);
// Overruns: give the trigger `dedupeKey: () => 'reconcile-poll'` and the job `collision: 'queue'` (or 'join'), and a
// tick while the last run is open meets the collision instead of running beside it. A YAML job with `collision` set
// gets this key emitted.
```

Behavior: the framework emits **exactly one** `domain_events` row per slot (idempotent across instances + restarts), runs **reconcile-on-boot** (one tick on startup — healing any downtime gap), and by default does **not** replay missed slots. **This replaces the old "self-perpetuating job chain"** (a handler enqueuing its own successor with a slot-keyed dedupe) — delete that pattern; declare `schedule:` instead.

**A tick belongs to no tenant**, so what reacts to it has none, and reading a `tenant_scoped` entity there throws. Read across tenants, then act in each; a job it starts names the tenant:

```ts
const due = await withAllTenants(() => this.invoices.findDue());
for (const invoice of due) {
  await withTenantScope(invoice.tenantId, () => this.invoices.sendReminder(invoice.id));
}
```

Rules: domain-tier only; a malformed `every` fails `gen-validate`; available on the drizzle/memory backends. See ADR-039.

## Entity `events:` block is sugar for change events

An entity's YAML may keep an `events:` block. At parse time each entry desugars into an equivalent `events/<name>.yaml` with `direction: change` and `aggregate: <entity>`. Both paths produce the same registry entry — inline blocks are convenience, not a second source of truth.

## Entity `emits:` for typed auto-emission

An entity can declare which change events its generated writes emit:

```yaml
# entities/contact.yaml
emits:
  - contact_created
  - contact_updated
  - contact_deleted
```

Each entry must resolve to an `events/<type>.yaml` with `direction: change` and `aggregate: contact`, or codegen hard-errors. The entity's generated service then publishes `<entity>_created`, `_updated` and `_deleted` in the write's transaction, whoever calls it: a route, a command, a job or your own use case. An upsert by natural key publishes `_created` or `_updated`, whichever it did and the entity declares, and nothing when no value changed or the row is soft-deleted (`typed-bus-and-outbox.md`, "An upsert, and an import"). `upsertMany` publishes none.

What fills each payload field, the first that fits:

1. `contact_id` (`<entity>_id`) is the row's `id`.
2. A column of the row. For a kind of a base (`inherits:`), the base's columns too.
3. `updated_by`, and `created_by` on a create, are the signed-in user. With nobody signed in, which includes what the app does itself (a job, an event handler, a sync): `null` when the field is `nullable`, else the system actor's id. On an `_updated` or `_deleted` event `created_by` falls to the next rules: whoever made that change didn't create the row.
4. Any other `nullable` field is `null`.
5. Anything else is a **generation error**, naming the event and the field. Add the column, make the field `nullable: true`, or take the event out of `emits:` and publish it yourself.

**A job triggered by an entity's own `_updated` event that updates that entity starts itself again, for ever.** Give its trigger a `when:` that is false for the job's own change (the `bridge` skill).

## What gets generated

Five files under `<backend_src>/shared/subsystems/events/generated/`, all reproduced from your YAML — never hand-edited:

| File | Contents |
|---|---|
| `types.ts` | Per-event interfaces, the `AppDomainEvent` discriminated union, and helpers `EventTypeName`, `EventOfType<T>`, `PayloadOfType<T>`. |
| `schemas.ts` | A Zod schema per payload, plus a keyed map for boundary validation. |
| `registry.ts` | `eventRegistry` — the runtime metadata map (direction, pool, aggregate, version, retry) read by the facade, the bridge, and startup validation. |
| `bus.ts` | The `TypedEventBus` facade with typed `publish<T>()` / `subscribe<T>()`. |
| `index.ts` | Re-export surface. |

The typed payload flows end to end: declaring `payload.contact_id: { type: uuid }` makes `PayloadOfType<'contact_created'>` require `contactId: string`, and `publish('contact_created', id, { ... })` typechecks the object against it.
