<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Change sources, sinks, and feature-module wiring

How you wire a integration integration end to end: the per-entity feature module, the
`IChangeSource<T>` adapter, the `IIntegrationSink<T>` write surface, the entity-YAML
`detection:` block, triggering runs, multi-tenancy, loopback, and testing.

Everything imports from `@shared/subsystems/integration`.

## The per-entity feature module

`IntegrationModule.forRoot(...)` in `AppModule` wires the substrate (cursor store, run
recorder, field differ, multi-tenant flag). For **each canonical entity you
integration**, write a feature module that binds:

- `INTEGRATION_CHANGE_SOURCE` — your adapter (one per `(provider, detection-mode, entity)`)
- `INTEGRATION_SINK` — your sink (one per canonical entity)
- `ExecuteIntegrationUseCase` — the orchestrator class itself
- optionally `INTEGRATION_FIELD_DIFFER` (custom diff rules) and/or
  `INTEGRATION_LOOPBACK_FINGERPRINT_STORE`

```ts
import { Module } from '@nestjs/common';
import {
  ExecuteIntegrationUseCase,
  INTEGRATION_CHANGE_SOURCE,
  INTEGRATION_SINK,
} from '@shared/subsystems/integration';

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

**Why `ExecuteIntegrationUseCase` lives here and not in `IntegrationModule`:** the
orchestrator depends on `INTEGRATION_CHANGE_SOURCE` + `INTEGRATION_SINK`, which are
per-feature. Nest resolves providers at module compile time; putting the
orchestrator in the global `IntegrationModule` would require those tokens globally,
which fails until your feature module is imported.

Inject `ExecuteIntegrationUseCase<CanonicalOpportunity>` wherever you trigger a run —
a scheduled job, a CLI command, a webhook handler, an operator UI button.

## Writing an `IChangeSource<T>`

The one port every adapter implements. The signature is
`listChanges(subscription, cursor, run?): AintegrationIterable<Change<T>>`:

```ts
interface IChangeSource<T> {
  readonly label: string;  // e.g. 'salesforce-poll-opportunity'
  listChanges(
    subscription: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AintegrationIterable<Change<T>>;
}

type Change<T> = {
  externalId: string;
  cursor: unknown;                     // typed internally; opaque at the seam
  source: 'poll' | 'cdc' | 'webhook';  // provenance for the run-log audit
  dedupKey?: string;                   // CDC replay_id / webhook event id when available
} & (
  | { operation: 'created' | 'updated'; record: T }   // canonical shape — provider mapping happens in the adapter
  | { operation: 'deleted' }                          // no record
  | { operation: 'unread'; error: unknown }           // `isDeleted` could not answer: that record fails
);
```

A worked poll adapter:

```ts
import { Injectable } from '@nestjs/common';
import type { IChangeSource, Change, IntegrationSubscriptionView } from '@shared/subsystems/integration';

@Injectable()
export class SalesforceOpportunityChangeSource
  implements IChangeSource<CanonicalOpportunity>
{
  readonly label = 'salesforce-poll-opportunity';

  constructor(
    private readonly sfdc: SalesforceClient,
    private readonly auth: SalesforceAuthStrategy,
  ) {}

  async *listChanges(
    sub: IntegrationSubscriptionView,
    cursor: unknown | null,
  ): AintegrationIterable<Change<CanonicalOpportunity>> {
    const typed = cursor as { systemModstamp?: string } | null;
    const since = typed?.systemModstamp ?? '1970-01-01T00:00:00Z';

    // Auth refresh wraps the upstream call — see rule 3 below.
    const records = await this.auth.withAuthRetry(sub.id, () =>
      this.sfdc.query(
        `SELECT Id, Name, Amount, StageName, SystemModstamp, IsDeleted
         FROM Opportunity
         WHERE SystemModstamp > ${since}
         ORDER BY SystemModstamp ASC`,
      ),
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

**Three rules for adapters:**

A source should give each record once a run, in its latest state: after a stop the last records are read again, and
several changes of one record are then played again (`audit-and-detection.md`, "What a source gives twice").

1. **Yield `operation: 'updated'` for existing-row changes.** The orchestrator
   computes `'created'` vs `'updated'` itself, based on whether
   `sink.findByExternalId` returns null. Don't pre-compute it in the adapter —
   you have no cheap way to check local state, and duplicating the check wastes
   DB round-trips. Yield `'deleted'` only when the source says the record was deleted ("Saying that a record was deleted").

2. **The cursor must never go backwards.** Order by your cursor column ASC.
   Records may share a cursor (a modified time, say): a run that stops among them
   reads them all again. Yielded out of order, a run that stops saves a position
   past records it never wrote.

3. **Auth refresh belongs in the adapter, not the orchestrator.** The
   orchestrator has no notion of session expiry. Wrap upstream client calls
   with a retry-on-auth-fail layer (if you installed the `auth` subsystem, its
   `withAuthRetry` helper is the canonical pattern).

**Cursor shapes are opaque at the seam** — the orchestrator persists
`change.cursor` and never interprets it. Type it however your provider needs
(`{ systemModstamp }`, `{ replayId }`, `{ ts }`, …). **Do not add mode-specific
methods** to `IChangeSource`; if a new mode emerges, add a value to the
`source` union and a metadata field, not a new port.

## Saying that a record was deleted

**A record that is missing is never a delete.** An empty answer, a list that is shorter than last time, a read that
breaks off and a fetch by id that finds nothing all leave every row as it is. Only a source that says so deletes.

Each of the shipped sources has a way to say it, and no record is needed for it:

| Source | How |
|---|---|
| `IncrementalReadBase` | `deleted: true` on the ref `enumerate` yields. It is not filtered, hydrated or converted, and `read()` leaves it out. For a record that comes whole with a mark on it, the member `isDeleted(record)` |
| `PollChangeSource` | the callback yields `{ deleted: true, externalId, cursor }` (`dedupKey` too under `provenance: cdc`) |
| `WebhookChangeSource` | the callback yields `{ deleted: true, externalId, cursor }` (and `eventId`) |

A provider that sends the deleted record whole, with a mark on it, needs one more member on the callback:

```ts
const fetchContacts: PollFetchCallback<Contact> = async function* (ctx) { /* yields records as usual */ };
fetchContacts.isDeleted = (record) => record.archived;
```

In an incremental read the same member is on the source, and is asked of each record after `toCanonical`, before
`matchesRecord`: a record that `toCanonical` answers `null` for is never asked, so it stays.

```ts
protected override isDeleted(record: CanonicalMessage): boolean {
  return record.deletedAt != null;
}
```

The adapter scaffold writes exactly this for a messaging `message`, so its `toCanonical` has to give a deleted message
back, not `null`. Its row is then deleted as the entity says: with
`soft_delete` it is kept and marked, without it the message is removed.

`isDeleted` answers `true` or `false`, and is not waited for. Anything else, a promise too, and a throw are that
record's error: its log row says `failed`, its row stays, and the run goes on. The same holds for a `deleted` that is
neither `true`, `false` nor left out (a provider's `1` or `'true'`).

`isDeleted` is looked for on the callback you hand to the source. A callback that was wrapped or bound
(`fetch.bind(client)`) has no such member, nor has one where the name is misspelt, and nothing says so: every delete then
arrives as an update.

**A webhook delivered again is applied again.** Nothing drops a repeated event (`dedupKey` is not read), so an old update
that arrives after a delete brings the record back, and the provider won't send the delete a second time. A webhook's
queue drops an event id it has already given, and gives a record's events in the provider's order.

**List deleted children before their parents** (see "A real delete" below).

### When the source has lost your position

Some providers forget where you were (an expired token), and you have to read everything again. An incremental read says
so, and the run records the first reason it is given:

```ts
ctx?.positionLost?.('410 fullSyncRequired');   // in `enumerate`, before reading from the start
```

It is on the run's result as `positionLost` and logged as a warning. Nothing is cleared: read everything, and rows are
updated in place. A record deleted while your position was lost may be in no answer, and its row stays. A polling
callback cannot say it, so a source whose token can end is an incremental read. `calendar.md` builds one.

## Writing an `IIntegrationSink<T>`

One sink per canonical entity. It speaks the *canonical* shape externally;
internal mapping (canonical → local columns, EAV dual-write, FK resolution)
stays inside:

```ts
interface IIntegrationSink<TCanonical> {
  readonly compares: Compares<TCanonical>;   // how each key of the record is compared
  findByExternalId(userId: string, externalId: string): Promise<Found<TCanonical> | null>;
  upsertByExternalId(userId: string, record: TCanonical, provider: string, tx?: DrizzleTx): Promise<{ id: string; saved: TCanonical }>;
  deleteByExternalId(userId: string, externalId: string, tx?: DrizzleTx): Promise<{ id: string } | null>;
}

// The record, and when and by whom its row was deleted, or `null` for a row that wasn't.
interface Found<T> { readonly record: T; readonly deleted: { readonly at: Date; readonly by: 'source' | 'person' } | null }
```

The generated `<entity>.sink.generated.ts` already does this. A sink you write by hand has the same shape
(`toCanonical` and `toWrite` are yours; the latter returns the repository's `OpportunityIntegrationWrite`):

```ts
import type { Compares, DrizzleTx, IIntegrationSink } from '@shared/subsystems/integration';

@Injectable()
export class OpportunityIntegrationSink implements IIntegrationSink<CanonicalOpportunity> {
  // One key for each member of CanonicalOpportunity (`audit-and-detection.md`, "Diffing").
  readonly compares: Compares<CanonicalOpportunity> = {
    externalId: 'not_compared', name: 'text', amount: 'decimal', stageName: 'value',
  };

  constructor(private readonly opportunities: OpportunityRepository) {}

  async findByExternalId(_userId: string, externalId: string) {
    const found = await this.opportunities.findByExternalIdProjected(externalId, 'salesforce-crm');
    return found && { record: toCanonical(found.record), deleted: found.deleted };  // MUST return canonical shape
  }

  async upsertByExternalId(userId: string, record: CanonicalOpportunity, provider: string, tx?: DrizzleTx) {
    const row = await this.opportunities.integrationUpsertOne(toWrite(record, userId), provider, tx);
    return { id: row.id, saved: toCanonical(row) };
  }

  deleteByExternalId(_userId: string, externalId: string, tx?: DrizzleTx) {
    return this.opportunities.deleteByExternalId(externalId, 'salesforce-crm', tx);
  }
}
```

**Rules for sinks:**

- **Take `tx` last, and use it for every statement** of the two writes. The runner opens the transaction that holds the
  row, the event and the log row. A statement that takes another connection from the pool can wait for ever. Don't open
  a transaction of your own on `this.db`. Declare `tx` with no default value: the runner counts the method's parameters.
- **A method that takes no `tx` is warned of once** and called before the transaction opens. Its row is then kept when
  the event or the log row fails. The second try doesn't write again: it sends what the first wrote. If that fails too,
  the row is there, its event is not, and the run's error says so. After a commit whose answer was lost the record is
  read again instead. A method that takes `tx` and ignores it isn't noticed.
- **Don't catch a database error on `tx`**, unless the statement stands in a transaction of its own on it
  (`tx.transaction`). Postgres refuses everything after a failed statement.
- **Don't call a provider's API inside the two writes.** The transaction stays open meanwhile. Fetch what you need in
  the source.
- **Name every key of the record in `compares`**, `'not_compared'` for one the sink doesn't write. A change
  in a key it doesn't name is not noticed; the log warns of it once a run.
- **A field of a `pattern: Integrated` entity can't be named `fields` or `id`,** which the synced record has already, nor
  `<relation>_external_id` beside a `belongs_to` of that name to a synced parent. Generation refuses it, by name.
- **`findByExternalId` MUST return canonical.** The differ compares it against
  `change.record` (also canonical). Mixing canonical and local shapes makes
  every row look "changed." Project the local row before returning.
- **Return the local id** so the orchestrator can record it on `integration_run_items.local_id`.
- **`deleteByExternalId` returns `null` when it changed no row**, so a delete read again does nothing (the generated
  repository does). It is called `deleteByExternalId`, whatever the row then does: the generated base refuses an
  override of the old name, `softDeleteByExternalId`, which would never be called.
- **Say in `findByExternalId` whether the row is deleted, and who deleted it** (`deleted: null` when it isn't, and always
  for a row that has no `soft_delete`). The runner reads it: see "A record deleted at its source".
- **Re-entry tolerance is the sink's job.** A webhook retry, or a run that reads the last records again,
  can deliver the same record twice — make the upsert idempotent (the generated
  repository's `integrationUpsertOne` is: `ON CONFLICT` on the row's identity,
  `(provider, external_id)`, in the caller's tenant). A write with no external id
  is refused: it has no identity to match a later run by.

### A record deleted at its source

A source says it (above), and the change has `operation: 'deleted'`. What happens to the row is the entity's
`integration.sink.delete`:

| `delete` | The row | Allowed |
|---|---|---|
| `soft` | `deleted_at` and `deleted_at_source` are set | only with `soft_delete`, where it is the default |
| `hard` | really deleted | only without `soft_delete`, where it is the default |
| `tombstone` | keeps its columns, loses `external_id` and `provider`; a row already deleted is left as it is | always |
| `noop` | nothing | always |

```yaml
integration:
  sink:
    delete: tombstone
```

**A real delete** takes what `repository.delete(id)` takes: parts, other rows with `on_delete: cascade`, a family
child's row and its base's, custom-field values. They go with no log row or event of their own. A row behind a
soft-deleted owner is found and deleted. It reaches only the run's tenant, and is refused inside `withAllTenants()`.
A reference that holds on to the row (`restrict`, the default of `belongs_to`; `no_action`) makes that one record fail:
the row stays, the log row is `deleted`, `failed`, with Postgres's sentence, which names both tables, and the run goes
on. It isn't read again by itself (unless every record of the run failed). So:

- **List deleted children before their parents**, the reverse of the order of creating, and sync a schedule's child
  entities before their parents'. A tree in one table can say `on_delete: set_null`.
- A `pattern: Junction` link refuses the delete of either end, and has no `on_delete:` to change that. Write the link as
  an entity instead (the entities skill, `links.md`): `part_of` the side that owns it goes with that side, and a
  `belongs_to` can say `on_delete: cascade`. Or write `delete: tombstone` on the entity. Where the source sends the link's
  delete too, listing it before the entity's is enough.
- `entity new` and `entity validate` warn once, naming every synced entity that a delete really deletes and what can
  hold it. Written `on_delete:`, `restrict` too, silences it. It names direct references only: not a reference onto a part of the entity, or onto a row that a cascade takes with it.
- **An entity that all tenants share (not `tenant_scoped`) is deleted by whichever tenant's sync hears of it first,** and
  every `on_delete: cascade` takes the other tenants' rows along: `entity new` and `entity validate` warn of it, naming
  whose. Write `restrict` or `set_null` on the reference, or `soft_delete` or `delete: tombstone` on the shared entity.
  Where a person can delete it too, they refuse the model instead (the entities skill, "What happens when the parent is deleted").

**A row the source deleted comes back** when the source has it again: the same id, one `_edited` event whose
`changedFields` names `deletedAt`, `updated` in the log. A hard delete leaves nothing to bring back: the source's next
send makes a new row, with a new id and `_created`.

A kind with a table of its own (`inherits:`) that the source deletes is marked, and the generated sink of its base can't
bring it back: the upsert refuses that kind, as it does any other write of it.

**What a person deleted stays deleted** (only with `soft_delete`; without it their delete removes the row, and the next
send makes a new one). The sync keeps its columns up to date, sends no event, and logs `updated` or `noop`.
`restore(id)` brings it back and empties `deleted_at_source`; an undelete of your own has to empty both columns. A row that was deleted before the upgrade to this counts as
a person's. A row belongs to its external id, not to a subscription: deleted by one, it stays deleted until another that
still has the record sends it again.

A feed loses the row either way: Postgres reports a real delete, and a marked row no longer matches.

### Whose row a synced record is

For an entity with `user_tracking`, the write names the row's owner in `userId`. The generated sink takes it from the
record, and for a record that leaves it out, from the run (`execute({ userId })`), which is what a sync per user wants. A
run for nobody passes `userId: 'system'`, as the poll and webhook examples below do. It is never an owner: a record that
names none in such a run fails, by name, before anything is written.

An external record has one owner per provider (and tenant): whoever it was first synced for. A later sync updates the
row and leaves its owner; to move it, `update` it. So when two people sync one shared record, the second one's run writes
the first one's row, and deletes it when its source says so, and the second person never reads it: sync what is shared
with one account (`calendar.md`, "Two people who both sync one shared calendar"). When `user_id` is a `belongs_to` onto a user that is itself integrated,
the write names the owner by that user's external id, as it does any parent. A row that arrives before its user belongs to
nobody (only a superuser reads it) until a later run finds the user.

### How a write names each parent

A `pattern: Integrated` entity's write names each `belongs_to` parent. Which key it carries depends on the parent:

| The parent | The write carries | The generated repository |
|---|---|---|
| is integrated (its table has `external_id_tracking`, e.g. `pattern: Integrated`) | `<relation>ExternalId`, the parent's external id | resolves it on the parent's `(provider, external_id)`, in the caller's tenant (`fkResolvers`) |
| is a family child (`inherits:`) whose base is integrated | `<relation>ExternalId` | resolves it on the **base's** `(provider, external_id)` and reads the id through the parent's own table (`via`), so a base row of another kind is unresolved |
| is not integrated (the app's own, `pattern: Base`) | the FK column itself, e.g. `homeId` | writes it as given (`localFks`) |

**A parent is found in the caller's tenant only.** One that only another tenant has is unresolved, exactly like one that
nobody has: a NOT NULL key fails the record, naming the external id, and a nullable one stays empty until this record is
written again after its parent has synced (nothing fills it in when the parent arrives). So a sync whose parents are tenant-scoped names its tenant, `execute({ …, tenantId })` (`null` means no tenant),
even when the entity it writes is not tenant-scoped itself, and never reaches across tenants. A soft-deleted parent,
or one another user owns, still resolves.

The local-id row is for a model like synced `light`s under a `home` the app owns. Home Assistant knows nothing about the
home, but the adapter does: it is syncing *for* a home (a connection belongs to one), so its `toCanonical` puts the
local id on the record. The default sink copies it (`homeId: record.homeId`); the canonical (the projection) already
carries the column, so there is nothing to widen. The record's value is the truth: an id is written, `null` clears the
column (the light left its room), and a record without the key leaves it alone. A NOT NULL key that is missing, null
or empty is refused, naming the column. Postgres checks that the id exists (one that names no home is a
`foreign_key_violation`), but not its tenant: put only ids from the caller's own tenant on the record.

Don't make the parent `pattern: Integrated` with a made-up external id to get past this: that puts provider columns
on a table no provider writes. Spec: `docs/specs/integration-local-parent-keys.md`.

## The `detection:` block — provider-keyed codegen factory

For poll-mode integrations you can declare detection config in the entity YAML
instead of hand-writing the adapter. Declare one `DetectionConfig` per
integration provider:

```yaml
# entities/opportunity.yaml
integration:
  providers:
    hubspot-crm:    { remote_entity: deal,        direction: inbound }
    salesforce-crm: { remote_entity: Opportunity, direction: inbound }

detection:
  hubspot-crm:
    mode: poll
    poll: { cursor: { kind: timestamp, field: hs_lastmodifieddate } }
    mapping: [ ... ]
    filters: [ ... ]
  salesforce-crm:
    mode: poll
    poll: { cursor: { kind: systemModstamp, field: SystemModstamp } }
    mapping: [ ... ]
    filters: [ ... ]
```

Codegen emits exactly one `<entity>-integration-source.module.ts` per entity,
regardless of provider count. It exports two runtime symbols (plus the module
class):

| Symbol | Type | Who fills it |
|---|---|---|
| `OPPORTUNITY_POLL_FETCH_REGISTRY` | `Record<string, PollFetchCallback<Opportunity>>` | you supply the fetch fns |
| `OPPORTUNITY_CHANGE_SOURCES` | `ReadonlyMap<string, IChangeSource<Opportunity>>` | factory output |

The factory iterates the parsed detection configs once and builds one change
source per provider — there is no per-provider symbol and no
`isMultiProvider` branch. Adding a provider to YAML changes the configs map's
contents and nothing in the generated symbol space.

Wire your fetch callbacks in a feature module:

```ts
import {
  OPPORTUNITY_POLL_FETCH_REGISTRY,
  OPPORTUNITY_CHANGE_SOURCES,
  OpportunityIntegrationSourceModule,
} from '@modules/opportunity-integration-source.module';
import type { OpportunityProvider } from '@modules/opportunity-integration-source.providers';
import { hubspotFetchOpportunities, salesforceFetchOpportunities } from './my-fetches';

@Module({
  imports: [OpportunityIntegrationSourceModule],
  providers: [
    {
      provide: OPPORTUNITY_POLL_FETCH_REGISTRY,
      useValue: {
        'hubspot-crm':    hubspotFetchOpportunities,
        'salesforce-crm': salesforceFetchOpportunities,
      } satisfies Record<OpportunityProvider, PollFetchCallback<Opportunity>>,
    },
  ],
})
export class OpportunityIntegrationWiringModule {}
```

The sibling `<entity>-integration-source.providers.ts` artifact exports the
`<EntityName>Provider` literal-union type — using `Record<OpportunityProvider, …>`
(or the `satisfies` form above) turns a provider-key typo into a compile error.

Your poll fetch callback receives exactly `{ subscription, cursor, filters }`.
Run-scope identity (`userId`, `tenantId`) is NOT threaded through the port — close
it over at adapter construction, or resolve it inside the callback via your own
services.

## Triggering a run

`ExecuteIntegrationUseCase` does not schedule itself.

**A run is the app's own work, whoever started it.** The source's reads, the sink's writes and the change emitter run as
`system`, with what the role `system` grants, in the tenant `tenantId` names. Leave `tenantId` out and it is the tenant of
whoever started the run: a job step's, or the person's who pressed "sync now". `userId` only says whose rows the sink
writes. So a button that starts a run checks the person's permission before it calls `execute`.

**With nobody signed in, `execute` has to be given `tenantId`** (`StartedByNobodyError`): a webhook, a script, your own timer.
`null` is rows that belong to no tenant, and what an app without tenants writes. That is you saying that a stranger's request
may start this sync with the app's own rights, so check the webhook's signature first. A job's step needs nothing.

Common triggers:

**Scheduled job (typical polling)** — wrap the use case in a job factory (the
use case is its dependency, by the assembly's token) whose step names one of
your pools, and trigger it from a scheduled event (see the `jobs` skill; a YAML
job, `definitions/jobs/*.yaml`, emits this shape for you):

```ts
import { defineJob, injected, jobFactory, step } from '@pattern-stack/jobs';
import { IntegrationAlreadyRunningError } from '@shared/subsystems/integration';
import { z } from 'zod';

export const opportunityPoll = jobFactory({
  deps: {
    execute: injected<ExecuteIntegrationUseCase<CanonicalOpportunity>>('OPPORTUNITY_INTEGRATION_USE_CASE__SALESFORCE_CRM'),
  },
  create: ({ execute }) =>
    defineJob({
      key: 'integration_opportunity_poll',
      input: z.object({ subscriptionId: z.string() }),
      output: z.object({ recordsProcessed: z.number() }),
      limits: { maxItems: 1, maxUsd: 1, maxCalls: 1, maxDurationMs: 600_000 },
      steps: (s) =>
        s.add('sync', step({
          limiter: 'batch',
          run: async ({ input, tenantId }) => {
            let result;
            try {
              result = await execute.execute({
                subscription: { id: input.subscriptionId, domain: 'opportunity' },
                userId: 'system', provider: 'salesforce-crm', direction: 'inbound', action: 'poll', tenantId,
              });
            } catch (error) {
              // Another run of this subscription has it: nothing to do, the next poll reads the rest.
              if (error instanceof IntegrationAlreadyRunningError) return { recordsProcessed: 0 };
              throw error;
            }
            // A run that stopped at a record or at its source is returned, not thrown: throw, or the step counts as
            // done. A run the app's stop ended is thrown (`app_is_stopping`): leave it, the job is finished elsewhere.
            if (result.status === 'failed') throw new Error(`sync ${result.runId} failed: ${result.error}`);
            return { recordsProcessed: result.recordsProcessed };
          },
        })),
    }),
});
```

A subscription has one run at a time (`audit-and-detection.md`, "One run at a time"). Take the refusal as done only
where the next run reads the same records, as a poll does. It should be rare: when it comes each time, a run is
holding the subscription and getting nowhere.

**Webhook handler** — don't sync in the handler. A subscription has one run at a time, so **two deliveries arriving
together are enough for a 409**, with no long run at all: the second one is refused, and a provider that doesn't send it
again loses its records. Store the delivery by starting a job with the records as its input, answer the provider, and let
the job's step sync them, with a retry policy long enough to outlast a normal run:

```ts
// The handler, after it has checked the signature. The job is in the database when this returns.
await this.jobs.start('opportunity_webhook', { subscriptionId: sub.id, records: body.records }, { tenantId: sub.tenantId });

// The job (`jobs`: `JobStarter`; `execute`: its dependency, as in the poll above).
input: z.object({ subscriptionId: z.string(), records: z.array(z.unknown()) }),
output: z.object({ recordsProcessed: z.number() }),
limits: { maxItems: 1, maxUsd: 1, maxCalls: 1, maxDurationMs: 1_800_000 },
steps: (s) =>
  s.add('sync', step({
    limiter: 'batch',
    // About ten minutes of trying: 5 s, 10 s, 20 s, 40 s, then a minute each. Longer than your longest run.
    retry: { initialIntervalMs: 5_000, backoffCoefficient: 2, maximumIntervalMs: 60_000, maximumAttempts: 15 },
    run: async ({ input, tenantId }) => {
      // Catch nothing: a refusal fails the attempt, and the next one tries again with the same records.
      const result = await execute.execute({
        subscription: { id: input.subscriptionId, domain: 'opportunity' },
        userId: 'system', provider: 'salesforce-crm', direction: 'inbound', action: 'webhook', tenantId,
        sourceOverride: new SalesforceWebhookChangeSource(input.records),
      });
      if (result.status === 'failed') throw new Error(`sync ${result.runId} failed: ${result.error}`);
      return { recordsProcessed: result.recordsProcessed };
    },
  })),
```

Jobs that wait their turn don't keep the order of the deliveries: an older one can be applied after a newer one. Where
that matters, have the source fetch each record's current state by its id instead of writing what the delivery carried.

Syncing in the handler is only safe with a provider that sends a delivery again after a 409, and keeps at it for longer
than your longest run. Then pass `sourceOverride` to `execute` there and catch nothing.

**Manual operator re-sync** — `action: 'manual'` distinguishes operator runs
from scheduled ones in the audit log:

```ts
await this.execute.execute({
  subscription: { id: subscriptionId, domain: 'opportunity' },
  userId: actor.id, provider: 'salesforce-crm',
  direction: 'inbound', action: 'manual', tenantId: actor.tenantId,
});
```

While another run has the subscription, this throws the 409 `integration_already_running` (with `runId` and
`startedAt`): tell the person that it is running.

## Emitting events on successful integration

With `integration.sink.emit_changes: true` on the entity, the runner publishes `<entity>_created`, `<entity>_edited` and
`<entity>_deleted` in the record's transaction; you write nothing. For an event of your own, publish it from the sink on
the `tx` it was given:

```ts
async upsertByExternalId(userId: string, record: CanonicalOpportunity, provider: string, tx?: DrizzleTx) {
  const row = await this.opportunities.integrationUpsertOne(toWrite(record, userId), provider, tx);
  await this.events.publish('opportunity_updated', row.id, {
    opportunityId: row.id, amount: row.amount, stageName: row.stageName, actorUserId: userId,
  }, { tx });
  return { id: row.id, saved: toCanonical(row) };
}
```

An error from a publish inside your sink is judged like the sink's other errors (a constraint on the event's row counts
as the record's); one from the generated emitter is not, unless Postgres can't read a value in it (class 22). On the
`redis` bus `tx` can't hold the event back, and a subscriber can hear of a row before it is committed.

The change-direction event lands in the `events_change` pool; downstream
consumers subscribe via their own handlers. See the `events` skill.

## Multi-tenancy

In an app with a `tenant_scoped` entity `integration.multi_tenant` has to be on: `entity new` refuses it off and prints
the line (`subsystem install integration` and `install identity` turn it on there). Whatever the flag says, a tenant that
is named is used, by the run recorder's list and the cursor store on every backend. So a subscription's row needs its
`tenant_id`: a run in a tenant reads and moves only that tenant's cursor.

Three things change when `multi_tenant: true`:

1. **`IntegrationModule.forRoot({ backend: 'drizzle', multiTenant: true })`** in
   `AppModule` — binds the multi-tenant flag the orchestrator and Drizzle
   backends inject.
2. **Every `execute()` call has a tenant**: the `tenantId` it is given (`null`: rows that belong to none), or the caller's. None throws
   `MissingTenantIdError` at entry, *before* a `integration_runs` row is opened (no
   dangling `status=running` rows). The Drizzle backends re-validate at their
   write boundary (defense in depth); all sites share one helper so error
   messages match.
3. **The schema does not change.** All three integration tables have `tenant_id` with the flag off too.

The memory backends (tests) keep tenants apart as the Drizzle ones do; with `multiTenant: true` the memory run list
also refuses a call that names none. A run of a subscription with no row for its tenant is refused at its start (404,
`integration_subscription_not_found`). A cursor save that changes no row throws `SubscriptionNotSavedError`, and the run
fails.

## Loopback suppression (optional)

Only needed if your system writes *outbound* to the upstream, which then echoes
the change back on the next inbound poll. Implement and bind a fingerprint
store:

```ts
interface ILoopbackFingerprintStore<T = unknown> {
  isEchoOfOwnWrite(entityType: string, externalId: string, record: T): Promise<boolean>;
}

{ provide: INTEGRATION_LOOPBACK_FINGERPRINT_STORE, useClass: RedisLoopbackStore }
```

Record a fingerprint (hash of the canonicalized record, TTL **shorter than the
poll interval**) on your outbound write path; `isEchoOfOwnWrite` returns true
when the next inbound change matches. The orchestrator's `@Optional()` inject
means consumers without a writeback path omit the binding — the check is
skipped. An echo is recorded as `operation='noop', status='skipped'` so you can
verify suppression in the audit log; the sink is never called.

## Testing

`IntegrationModule.forRoot({ backend: 'memory' })` plus memory feature-module fakes
gives an end-to-end test with no Postgres:

```ts
import { AccessModule } from '@shared/nest-access.module';
import { IntegrationModule, MemoryRunRecorder } from '@shared/subsystems/integration';

const moduleRef = await Test.createTestingModule({
  imports: [
    AccessModule.forRoot({ source: 'config', grants: { system: {} }, defaultRole: null, tenants: false, routed: [] }),
    IntegrationModule.forRoot({ backend: 'memory' }),
    OpportunityIntegrationTestModule,  // same shape as the real feature module, with fakes
  ],
}).compile();

const orch = moduleRef.get(ExecuteIntegrationUseCase);
const recorder = moduleRef.get(MemoryRunRecorder);

await orch.execute({ /* ... */ });

const runs = recorder.getRunsForSubscription('sub-1');   // ergonomic test helpers
expect(runs[0].status).toBe('success');
expect(recorder.getItemsForRun(runs[0].id)).toHaveLength(3);
```

Unit-test sinks against a real test DB (or a transaction-wrapping mock);
unit-test adapters against an HTTP mock for the upstream API; integration-test
the full stack against real Postgres for end-to-end coverage.
