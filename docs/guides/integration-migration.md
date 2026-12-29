# Migrating a bespoke sync pipeline to the integration subsystem

Who this is for: consumers already running custom `CrmSyncService` /
`ExecuteSync` / hand-rolled cursor-store code that predates the integration
subsystem. The obvious reference case is the reference app's CRM sync —
~800 LOC across three commits that this subsystem extracted and
generalized. The steps below describe the exact migration path that
validated the subsystem's shape.

If you're starting a new project, you don't need this guide — read
[Integration subsystem](../CONSUMER-SETUP.md#integration-subsystem) in CONSUMER-SETUP
instead.

## The decision you're making

Before any code moves: confirm the subsystem fits your detection model.
It's optimized for the five-step dance every external integration repeats:

> detect upstream change → diff against local state → apply → record
> delta → emit event

Steps 2–5 are machinery shared across integrations. Step 1 varies per
provider but has exactly three shapes — poll, CDC, webhook — which the
port's `ChangeSource` enum covers. If your pipeline fundamentally does
something else (streaming projections, hand-reconciled invariants, a
Kafka topology where downstream systems own their cursors), the
subsystem is not for you.

## Step 0 — Install the subsystem

```bash
codegen subsystem install integration
```

This lands the protocols (`IChangeSource<T>`, `IIntegrationSink<T>`,
`ICursorStore`, `IFieldDiffer<T>`, `IIntegrationRunRecorder`), the Drizzle +
Memory backends, the orchestrator, the default differ, and injects the
`integration:` block into your config. drizzle-kit will now see the three audit
tables (`integration_subscriptions`, `integration_runs`, `integration_run_items`) as pending
diffs; generate a migration:

```bash
bunx drizzle-kit generate --name add_integration_audit_tables
bunx drizzle-kit migrate
```

At this point the subsystem is installed but nothing is using it. Your
bespoke pipeline keeps running unchanged.

## Step 1 — Introduce `IChangeSource<T>` adapters, provider by provider

Wrap your existing upstream code as an `IChangeSource<T>` implementation.
The implementation doesn't need to change its internal logic — it just
needs to expose the yield-changes shape:

### Before

```ts
// Old: bespoke SalesforceSyncService pulling Opportunity changes.
class SalesforceSyncService {
  async runOpportunitySync() {
    const cursor = await this.cursorRepo.get('sfdc-opp');
    const records = await this.sfdc.query(...);
    for (const r of records) {
      await this.diffAndWrite(r);
      await this.cursorRepo.set('sfdc-opp', r.SystemModstamp);
    }
  }
  // ...diffAndWrite, cursor advance, audit writes all inline...
}
```

### After

```ts
// New: adapter implements IChangeSource<T>. The orchestrator owns the loop.
import type { IChangeSource, Change, IntegrationSubscriptionView } from '@shared/subsystems/integration';

@Injectable()
export class SalesforceOpportunityChangeSource
  implements IChangeSource<CanonicalOpportunity>
{
  readonly label = 'salesforce-poll-opportunity';

  constructor(private readonly sfdc: SalesforceClient) {}

  async *listChanges(
    _sub: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AsyncIterable<Change<CanonicalOpportunity>> {
    const typed = cursor as { systemModstamp?: string } | null;
    const since = typed?.systemModstamp ?? '1970-01-01T00:00:00Z';
    const records = await this.sfdc.query(
      `SELECT ... FROM Opportunity WHERE SystemModstamp > ${since}`,
    );
    for (const r of records) {
      const change = { externalId: r.Id, cursor: { systemModstamp: r.SystemModstamp }, source: 'poll' as const };
      // A delete carries no record.
      yield r.IsDeleted
        ? { ...change, operation: 'deleted' }
        : { ...change, operation: 'updated', record: toCanonicalOpportunity(r) };
    }
  }
}
```

The cursor shape is opaque at the port seam — your strategy types it
internally. For polling, `{ systemModstamp }`; for CDC, `{ replayId }`;
for webhook, `{ ts }`.

**Decide once per provider:** whether the adapter is one `IChangeSource`
per canonical entity (recommended — narrower scope, one label per
run-log row) or one `IChangeSource` that yields a discriminated union.
The first shape composes better with the orchestrator.

## Step 2 — Introduce `IIntegrationSink<T>` for each canonical entity

Your existing services (`OpportunityService`, `AccountService`) know how
to write local rows. The sink wraps them, speaking the canonical shape
externally:

```ts
@Injectable()
export class OpportunityIntegrationSink implements IIntegrationSink<CanonicalOpportunity> {
  readonly compares: Compares<CanonicalOpportunity> = { /* one key for each member of CanonicalOpportunity */ };

  constructor(
    private readonly svc: OpportunityService,
    private readonly fields: FieldValueService,  // for EAV dual-write
  ) {}

  async findByExternalId(userId: string, externalId: string) {
    const local = await this.svc.findByExternalId(userId, externalId);
    return local ? { record: toCanonical(local), deleted: null } : null;  // or when and by whom it was deleted
  }

  async upsertByExternalId(
    userId: string,
    record: CanonicalOpportunity,
    provider: string,
    tx?: DrizzleTx,
  ) {
    // `tx` is the runner's: the row, the event and the log row commit together. Every statement
    // here uses it (the EAV field writes too), and you open no transaction of your own.
    const row = await this.repo.integrationUpsertOne(toWrite(record, userId), provider, tx);
    await this.fields.syncFromCanonical(row.id, record.fields ?? {}, tx);
    return { id: row.id, saved: toCanonical(row) };
  }

  async deleteByExternalId(userId: string, externalId: string, tx?: DrizzleTx) {
    return this.repo.deleteByExternalId(externalId, 'salesforce-crm', tx);
  }
}
```

The sink is where all your provider-specific write policy lives (EAV
dual-write, FK resolution, provider field stamping). The subsystem does
not prescribe any of that — sinks are intentionally consumer-owned.

## Step 3 — Swap your orchestrator call for `ExecuteIntegrationUseCase`

Replace the bespoke sync-loop invocation with the generic orchestrator.
The feature module binds source + sink + orchestrator:

```ts
@Module({
  providers: [
    { provide: INTEGRATION_CHANGE_SOURCE, useClass: SalesforceOpportunityChangeSource },
    { provide: INTEGRATION_SINK,          useClass: OpportunityIntegrationSink },
    ExecuteIntegrationUseCase,
  ],
  exports: [ExecuteIntegrationUseCase],
})
export class OpportunityIntegrationModule {}
```

Then wherever your old scheduler / CLI / trigger ran the bespoke service:

```ts
// Before:
// await this.salesforceSyncService.runOpportunitySync();

// After:
const result = await this.executeIntegration.execute({
  subscription: { id: subscriptionId, domain: 'opportunity' },
  userId: actorId,
  provider: 'salesforce-crm',
  direction: 'inbound',
  action: 'poll',
  // Whose rows it works on; `null` for rows that belong to no tenant. Nobody is signed in where a scheduler
  // or a CLI calls this, so it has to be said, or the run is refused.
  tenantId: null,
});

if (result.status === 'failed') {
  // result.error is the cause; partial progress is in result.recordsProcessed
  throw new Error(`sync ${result.runId} failed: ${result.error}`);
}
```

## Step 4 — Delete the old code

Once the new path is running in production for one full sync cycle (and
you've spot-checked the audit log against your expected changes):

- Delete the bespoke orchestrator class.
- Delete the bespoke cursor repository — the subsystem owns
  `integration_subscriptions.cursor` now.
- Delete the bespoke audit writes — `ExecuteIntegrationUseCase` writes
  `integration_runs` + `integration_run_items` on every run.
- Delete any one-off "re-run since timestamp" scripts — use the
  orchestrator's `action: 'manual'` mode with a temporary
  `sourceOverride` instead.

CLAUDE.md's "no backwards compatibility" principle applies: don't leave
deprecated versions, don't ship parallel paths, don't keep the old
schema tables around. Cut cleanly.

## Step 5 — Backfill historical runs (optional)

If your bespoke pipeline wrote its own audit log and you want a unified
history in `integration_runs` / `integration_run_items`, that's a one-off ETL. The
subsystem's recorder writes one row per run at the end of the loop, so
backfilling is a matter of rewriting old audit rows into the new schema.
Don't invest in this unless downstream consumers (dashboards,
drift-detection queries) actually read the old log.

## Things you will notice

- **The cursor is saved once, at the end of a run.** A run that stops before a
  record saves a position before it. A source that throws mid-run leaves the
  cursor before the last settled time, and the next run reads those records again,
  as `noop`.

- **A failed run is returned, not thrown.** An error that isn't the record's own
  stops the run before that record; a record's own error is logged and passed
  over, unless every record fails, when the cursor stays. A job that runs a sync
  has to throw when `status` is `failed`.

- **What is compared is what is written.** Each sink says of every key of the record how it is compared
  (`compares`, required; see `consumer-skills/integration/audit-and-detection.md`, "Diffing"). A sink you write by
  hand names every key, `'not_compared'` for one it doesn't write; a change in a key it doesn't name is not noticed,
  and the log warns of it once a run. A column the sync should leave alone goes in `integration.sink.exclude_fields`.

- **Loopback-fingerprint suppression is opt-in.** If your pipeline has an
  outbound writeback path that echoes back on the next inbound poll,
  bind an `ILoopbackFingerprintStore` to `INTEGRATION_LOOPBACK_FINGERPRINT_STORE`
  in your feature module. The orchestrator's `@Optional()` inject means
  absence is fine — if you don't need it, don't provide it.

## Migrating from a hand-authored `IChangeSource` to a provider-keyed `detection:` block

Before ADR-033.1 c (#251) shipped, consumers wired one
`IChangeSource<T>` per `(entity, provider)` tuple in their own NestJS
module — the canonical example is
[pattern-stack/sales-patterns-ts#60](https://github.com/pattern-stack/sales-patterns-ts/pull/60),
which hand-authored six tuples (3 entities × 2 providers).

**Before — one module per `(entity, provider)` tuple:**

```ts
@Module({
  providers: [
    HubspotOpportunityChangeSource,
    SalesforceOpportunityChangeSource,
    { provide: HUBSPOT_OPPORTUNITY_CHANGE_SOURCE,    useExisting: HubspotOpportunityChangeSource },
    { provide: SALESFORCE_OPPORTUNITY_CHANGE_SOURCE, useExisting: SalesforceOpportunityChangeSource },
  ],
  exports: [HUBSPOT_OPPORTUNITY_CHANGE_SOURCE, SALESFORCE_OPPORTUNITY_CHANGE_SOURCE],
})
export class HandAuthoredOpportunityIntegrationModule {}
```

Each adapter class boilerplated the cursor-management + diffing scaffold
the runtime now owns; provider names appeared in TS symbols
(`HUBSPOT_OPPORTUNITY_CHANGE_SOURCE`, `SalesforceOpportunityChangeSource`),
so adding a third provider was a six-file edit.

**After — entity YAML drives a single generated module:**

```yaml
# entities/opportunity.yaml
detection:
  hubspot-crm:    { mode: poll, poll: { ... }, mapping: [...], filters: [...] }
  salesforce-crm: { mode: poll, poll: { ... }, mapping: [...], filters: [...] }
```

```ts
// src/modules/opportunity-integration-source.module.ts (generated)
export const OPPORTUNITY_POLL_FETCH_REGISTRY = Symbol('OPPORTUNITY_POLL_FETCH_REGISTRY');
export const OPPORTUNITY_CHANGE_SOURCES      = Symbol('OPPORTUNITY_CHANGE_SOURCES');

@Module({
  providers: [{
    provide: OPPORTUNITY_CHANGE_SOURCES,
    inject: [OPPORTUNITY_POLL_FETCH_REGISTRY],
    useFactory: (fetches) =>
      new Map(Object.entries(OPPORTUNITY_DETECTION_CONFIGS).map(
        ([provider, cfg]) => [provider, buildChangeSource(cfg, fetches[provider])],
      )),
  }],
  exports: [OPPORTUNITY_CHANGE_SOURCES],
})
export class OpportunityIntegrationSourceModule {}
```

The consumer ships only the typed fetch callbacks plus the registry
binding; cursor management, mapping application, and filter evaluation
are owned by `buildChangeSource()`'s `PollChangeSource<T>` /
`WebhookChangeSource<T>` primitives. Adding `salesforce-crm` to a
hubspot-only entity is a one-line YAML diff. See
[CONSUMER-SETUP.md#detection-block---provider-keyed-codegen-factory-module](../CONSUMER-SETUP.md#detection-block--provider-keyed-codegen-factory-module)
for the full registry-binding shape.

Once this migration completes, the hand-authored modules in
sales-patterns-ts#60 become deletable.

## Further reading

- [Integration subsystem](../CONSUMER-SETUP.md#integration-subsystem) — fresh-install
  guide.
- `.claude/skills/integration/SKILL.md` + L1 files — agent-facing decision
  map.
- Epic #60 — design rationale, `IChangeSource<T>` compromise analysis,
  ADR-0003 audit model shape, the reference app's extraction verdict.
