/**
 * Pattern-stack wiring usage (PW-3a; auth S-2), as a consumer writes it: the app `project init` wrote (`compose.ts`, its
 * `database` system, PW-4), then CRUD through the use cases. Copied into the smoke project's `src/`: the compile
 * half type-checks it (every key it reads is the composition's real API); `--postgres <url>` runs it.
 */
import { and, eq, sql } from 'drizzle-orm';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';
import { accountTags } from './modules/account-tags/account-tag.entity';
import {
  IntegrationRunner,
  integrationRuns,
  integrationSubscriptions,
  type Change,
  type IChangeSource,
  type IIntegrationSink,
} from './shared/subsystems/integration/core';
import {
  authOAuthState,
  finishOAuthConnect,
  OAuth2RefreshStrategy,
  startOAuthConnect,
  type AuthCredentials,
  type ParsedRefreshResponse,
} from './shared/subsystems/auth/core';
import { connections } from './modules/connections/connection.entity';
import { memberships } from './modules/identity/memberships/membership.entity';
import { IDENTITY_REQUESTER_CHANNEL, PostgresRequesterCache, requestFacts, type RequesterOutcome } from './shared/subsystems/identity/core';
import { PgNotifyListener, listenerPoolOf } from './shared/subsystems/events/pg-notify';
import { requireRequester, systemActor, withNoRequester, type RequesterContext } from './shared/base-classes/tenant-context';
import { Access } from './shared/access/index';
import { asActor } from './shared/access/testing';
import { BadRequestError, ConflictError, ForbiddenError, errorBody, isAppError } from './shared/errors';
import { composeApp } from './compose';
import { registerOpenApiSchemas } from './generated/openapi';
import { NotFoundError } from './shared/errors';
import { invokeCommand } from './shared/commands';
import { COMMANDS, commandNamed, type App } from './generated/commands';
import type { Permission } from './generated/permissions';
import { OpenApiRegistry } from './shared/openapi';
// test/smoke/_openapi-refs.ts, copied in beside this file: the Nest OpenAPI gate's own `$ref` closure check.
import { danglingRefs } from './openapi-refs';
import type { CrmRepositories } from './modules/crm/module';

/** Who does the CRUD: a person, in no workspace. Everything runs as somebody, and the tripwire holds that. */
const PERSON: RequesterContext = { userId: '00000000-0000-4000-8000-0000000000c1', roles: ['member'] };
const WORKSPACE = '00000000-0000-4000-8000-0000000000d1';

const permissions = new Access<Permission>();

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`crud-check: ${what}`);
};

/** A hand-written context service's shape (d27, PW-3b): it takes the context's repository bundle, not the classes. */
async function accountNames(repositories: CrmRepositories): Promise<string[]> {
  return (await repositories.account.list()).map((a) => a.name);
}

/** Every entity's DTO schemas register, and the document carries them (PW-3b). Needs no database. */
export async function openApiCheck(): Promise<void> {
  const openApi = new OpenApiRegistry();
  registerOpenApiSchemas(openApi);
  const doc = await openApi.build({ title: 'pattern-stack smoke', version: '0.0.0' });
  const schemas = doc.components.schemas;
  for (const name of ['CreateAccountDto', 'UpdateAccountDto', 'AccountOutputDto', 'PersonOutputDto', 'NoteOutputDto']) {
    assert(name in schemas, `openapi.ts registers ${name}: ${Object.keys(schemas).join(', ')}`);
  }
  // The sign-in starter's connection holds the encrypted tokens: no schema, no command (USER-1).
  assert(!/connection|TokenEncrypted/i.test(JSON.stringify(doc)), 'nothing in the document mentions a connection');
  assert(!COMMANDS.some((c) => c.name.startsWith('connection ')), 'no command reaches a connection');
  const dangling = danglingRefs(doc);
  assert(dangling.length === 0, `every $ref resolves: ${dangling.join(', ')}`);
  // Each request DTO's prefill is one its own schema accepts, as the Nest gate holds Try it out to.
  for (const [name, component] of Object.entries(schemas)) {
    if (!/^(Create|Update)\w+Dto$/.test(name)) continue;
    const example = (component as { example?: unknown }).example;
    if (example === undefined) continue;
    const parsed = openApi.schemaNamed(name)!.safeParse(example);
    assert(parsed.success, `${name}'s example parses with its own schema: ${JSON.stringify(parsed.error?.issues)}`);
  }
}

export async function crudCheck(url: string): Promise<void> {
  const app = composeApp({ databaseUrl: url });
  assert(app.order.includes('integration'), `the integration system is composed: ${app.order.join(', ')}`);
  assert(
    app.order.indexOf('auth') > app.order.indexOf('settings') && app.order.indexOf('connections') > app.order.indexOf('auth'),
    `auth is composed after settings, and connections after auth: ${app.order.join(', ')}`,
  );
  assert(app.order.indexOf('customFields') < app.order.indexOf('crm'), `crm is composed after customFields, whose FieldValueService it takes: ${app.order.join(', ')}`);
  await app.start();
  try {
    await app.system('access').runAs(PERSON, () => crud(app, url));
  } finally {
    await app.stop();
  }
}

async function crud(app: App, url: string): Promise<void> {
  const { db } = app.system('database');
  const crm = app.module('crm');
  const billing = app.module('billing');
  const jobs = app.system('jobs');

  const account = await crm.account.useCases.create.execute({ name: 'Acme', status: 'active' });
  assert(account.id, 'create returns a row with an id');
  const found = await crm.account.useCases.findById.execute(account.id);
  assert(found.name === 'Acme', 'findById reads it back');

  // Events (S-1): invoice's create publishes invoice_created in its transaction; the events system's drain delivers it.
  // The handler runs as the app itself, not as whoever created the invoice (ACCESS-2b-1), with what `system` is granted.
  // `inTenant` is what the handler runs in, `named` what the event says: each a tenant, null (the rows that belong to none), or 'none said'.
  type Said = string | null | 'none said';
  const delivered: Array<{ invoiceId: string; amountCents: number; as: string; inTenant: Said; named: Said }> = [];
  app.system('events').typed.subscribe('invoice_created', async (event) => {
    await billing.invoice.useCases.findById.execute(event.payload.invoiceId);
    permissions.require('invoice.read');
    const who = requireRequester();
    const said = (of: object): Said => ('tenantId' in of ? (of.tenantId as string | null) : 'none said');
    delivered.push({ ...event.payload, as: String(who.kind), inTenant: said(who), named: said(event.metadata ?? {}) });
  });

  const contact = await crm.contact.useCases.create.execute({ email: 'a@acme.test', accountId: account.id });
  const invoice = await billing.invoice.useCases.create.execute({ amountCents: 1200, accountId: account.id });
  const inWorkspace = await app
    .system('access')
    .runAs({ ...PERSON, tenantId: WORKSPACE }, () => billing.invoice.useCases.create.execute({ amountCents: 1300, accountId: account.id }));
  for (let i = 0; i < 100 && delivered.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert(
    delivered.some((p) => p.invoiceId === invoice.id && p.amountCents === 1200),
    `the events system drains invoice_created to its subscriber: ${JSON.stringify(delivered)}`,
  );
  // An invoice belongs to no tenant, so one written by somebody in no workspace says null, and never nothing (ACCESS-2b-1).
  for (const [id, tenant] of [[invoice.id, null], [inWorkspace.id, WORKSPACE]] as const) {
    const told = delivered.filter((p) => p.invoiceId === id);
    assert(
      told.length === 1 && told[0]!.as === 'system' && told[0]!.named === tenant && told[0]!.inTenant === tenant,
      `a handler runs once, as the app, in the tenant the event names (${tenant}): ${JSON.stringify(told)}`,
    );
  }
  // Each invoice started an `invoice.follow_up` run, which reads it: both are over before anything here deletes one.
  await until('each invoice has its follow-up run, completed', async () => {
    const runs = (await Promise.all([SYSTEM_TENANT, WORKSPACE].map((tenantId) => jobs.store.listRuns({ tenantId, jobKey: 'invoice.follow_up', limit: 20 })))).flat();
    assert(!runs.some((r) => r.status === 'failed'), `no follow-up run fails: ${JSON.stringify(runs.map((r) => r.error))}`);
    return runs.filter((r) => r.status === 'completed').length === 2;
  }, 20_000);
  await billing.invoice.useCases.delete.execute(inWorkspace.id);
  assert(contact.accountId === account.id && invoice.accountId === account.id, 'each service writes through its own repository');

  // A joined-table child: its repository writes the base row and its own in one transaction (RFC-0006).
  const person = await crm.person.useCases.create.execute({ displayName: 'Ada L.', firstName: 'Ada' });
  const personBack = await crm.person.useCases.findById.execute(person.id);
  assert(personBack.firstName === 'Ada', 'a child is created through its base and read back');
  // LAYER-2: a child's search sorts on its own columns; one of its base's, together with a filter, is refused.
  const people = await crm.person.useCases.search.execute({ firstName: 'Ada', sort_by: 'first_name' });
  assert(people.items.some((p) => p.id === person.id && p.displayName === 'Ada L.'), 'a child search answers flat rows');
  let unsortable: unknown;
  try {
    await crm.person.useCases.search.execute({ firstName: 'Ada', sort_by: 'display_name' });
  } catch (err) {
    unsortable = err;
  }
  assert(
    unsortable instanceof BadRequestError && (errorBody(unsortable) as { code?: string }).code === 'sort_not_combinable',
    `a filtered child search sorted by a base column is a sort_not_combinable 400: ${String(unsortable)}`,
  );
  // The base is no include of a child's page, as of its `get`: its columns are in the row. A compile error, never run.
  // @ts-expect-error `party` is the base relation
  void (() => crm.person.service.page({}, { include: { party: true } }));

  assert((await accountNames(crm.repositories)).includes('Acme'), 'a context service reads through the bundle');

  await integrationCheck(app);
  // The provider sends the browser back to a route nobody has to be signed in for, so this starts as nobody.
  await withNoRequester(() => authCheck(app));
  await identityCheck(app, url);
  await workspaceCommandsCheck(app);

  // A junction inside crm (PW-3c): attached from one parent, listed from the other, read from `crm.junctions`.
  const tag = await crm.tag.useCases.create.execute({ label: 'priority' });
  const link = await crm.account.service.attachTag(account.id, tag.id, { note: 'from the smoke' });
  assert(link.accountId === account.id && link.tagId === tag.id, 'a parent attaches through the junction service');
  const tagged = await crm.tag.service.accountsList(tag.id);
  assert(tagged.some((t) => t.entity.id === account.id && t.link.note === 'from the smoke'), 'the other parent lists it');
  assert((await crm.junctions.accountTag.findByAccountId(account.id)).length === 1, 'the junction service reads the link');
  await crm.account.service.detachTag(account.id, tag.id);
  assert((await db.select().from(accountTags).where(eq(accountTags.accountId, account.id))).length === 0, 'a parent detaches it');
  await crm.tag.useCases.delete.execute(tag.id);

  // LAYER-3: a service records its writes on the events system's bus, which the composition passed it. A link has no
  // `id`, so its events are known by the pair.
  const recorded = async (aggregateId: string) =>
    (await db.execute<{ type: string }>(sql`SELECT type FROM domain_events WHERE aggregate_id = ${aggregateId} ORDER BY type`)).rows.map((r) => r.type);
  assert((await recorded(account.id)).join() === 'account.created', `account's create is recorded: ${await recorded(account.id)}`);
  const linkEvents = await recorded(`${account.id}:${tag.id}`);
  assert(linkEvents.join() === 'account_tag.created,account_tag.deleted', `a link's events, by the pair: ${linkEvents}`);

  // EAV: a lead's custom fields go to custom_fields' field_values in the same transaction as the row, and read back
  // merged (the composition built FieldValueService in customFields before crm's lead repository and service).
  const customFields = app.module('customFields');
  await customFields.fieldDefinition.useCases.create.execute({ entityType: 'lead', key: 'budget' });
  const userId = '00000000-0000-4000-8000-000000000001';
  const lead = await crm.lead.useCases.create.execute({ name: 'Ada', userId, fields: { budget: 5000 } });
  const leadBack = await crm.lead.useCases.findByIdWithFields.execute(lead.id);
  assert(leadBack?.fields.budget === 5000, `a lead's custom field reads back: ${JSON.stringify(leadBack?.fields)}`);
  await crm.lead.useCases.update.execute(lead.id, { fields: { budget: 6000 } });
  const leads = await crm.lead.useCases.listWithFields.execute();
  assert(leads.some((l) => l.id === lead.id && l.fields.budget === 6000), 'an update rewrites the value, and the list merges it');
  // LAYER-3: the row, its event and then its custom fields share one transaction. The last is refused; all three go.
  await db.execute(sql`ALTER TABLE field_values ADD CONSTRAINT no_thirteen CHECK (value::text <> '13')`);
  const refusedLead = await crm.lead.useCases.create.execute({ name: 'Refused', userId, fields: { budget: 13 } }).then(() => 'stored', () => 'refused');
  await db.execute(sql`ALTER TABLE field_values DROP CONSTRAINT no_thirteen`);
  const refusedRows = await db.execute<{ hit: number }>(sql`
    SELECT 1 AS hit FROM leads WHERE name = 'Refused' UNION ALL
    SELECT 1 FROM domain_events WHERE type = 'lead.created' AND payload->'snapshot'->>'name' = 'Refused'`);
  assert(refusedLead === 'refused' && refusedRows.rows.length === 0, `a refused custom field leaves no lead and no event: ${refusedLead}, ${refusedRows.rows.length} rows`);
  assert((await recorded(lead.id)).includes('lead.created'), "a stored lead's create is recorded");

  const page = await crm.account.useCases.list.execute();
  assert(page.items.some((a) => a.id === account.id), 'list pages it');
  // LAYER-2: the service's search takes its caller's read, as `page` does.
  const active = await crm.account.service.search({ status: 'active' }, { read: { columns: { id: true } } });
  const narrow = active.items.find((a) => a.id === account.id);
  // @ts-expect-error `name` was not asked for
  assert(narrow !== undefined && narrow.name === undefined, "a search returns its caller's columns only");
  const byStatus = await crm.account.useCases.findByStatus.execute('active');
  assert(byStatus.some((a) => a.id === account.id), 'the declarative query finds it');

  const updated = await crm.account.useCases.update.execute(account.id, { name: 'Acme 2' });
  assert(updated.name === 'Acme 2', 'update writes');
  assert((await recorded(account.id)).includes('account.field_changed'), 'an update records what changed');

  // A part (PART-1, ADR-048 §2): the invoice reads its lines in one statement, and deleting it deletes them.
  const line = await billing.invoiceLine.useCases.create.execute({ invoiceId: invoice.id, description: 'Seats', amountCents: 1200 });
  const withLines = await billing.repositories.invoice.findById(invoice.id, { with: { lines: true } });
  assert(withLines?.lines.length === 1 && withLines.lines[0]?.id === line.id, 'an owner reads its parts through the inverse edge');
  await billing.invoice.useCases.delete.execute(invoice.id);
  assert((await billing.repositories.invoiceLine.findById(line.id)) === null, "a part is deleted with its owner (ON DELETE CASCADE)");
  // A link is an entity (PART-3): a self-link is written by its natural key and read from both ends in one statement.
  const wideTag = await crm.tag.useCases.create.execute({ label: 'finance' });
  const narrowTag = await crm.tag.useCases.create.execute({ label: 'invoicing' });
  const pair = { fromTagId: narrowTag.id, toTagId: wideTag.id, type: 'narrower_than' } as const;
  const linked = await crm.repositories.tagLink.upsertByNaturalKey(pair);
  const relinked = await crm.repositories.tagLink.upsertByNaturalKey({ ...pair, note: 'reviewed' });
  assert(linked.created && !relinked.created && relinked.row.id === linked.row.id, 'a self-link upserts on its natural key');
  const ends = await crm.repositories.tag.findById(wideTag.id, {
    columns: { label: true },
    with: { linksFrom: true, linksTo: { columns: { note: true }, with: { fromTag: { columns: { label: true } } } } },
  });
  assert(
    ends?.linksFrom.length === 0 && ends.linksTo[0]?.note === 'reviewed' && ends.linksTo[0].fromTag.label === 'invoicing',
    `a self-link reads from either end: ${JSON.stringify(ends)}`,
  );
  await versionsCheck(app);
  await crm.contact.useCases.delete.execute(contact.id);
  await crm.account.useCases.delete.execute(account.id);
  let notFound: unknown;
  try {
    await crm.account.useCases.findById.execute(account.id);
  } catch (err) {
    notFound = err;
  }
  assert(notFound instanceof NotFoundError && notFound.status === 404, 'a deleted id is a NotFoundError (404)');
  // LAYER-2: the not-found is the service's API read's (`get`); the plain forwarder beside it stays nullable.
  assert((await crm.account.service.findById(account.id)) === null, "the service's plain findById still answers null");
  let fieldsNotFound: unknown;
  try {
    await crm.lead.useCases.findByIdWithFields.execute(account.id);
  } catch (err) {
    fieldsNotFound = err;
  }
  assert(fieldsNotFound instanceof NotFoundError, 'a missing row is a NotFoundError from the custom-field read too');

  await commandsCheck(app);
}

/**
 * Versions (VERSION-1): a draft is published through its service, a frozen one refuses writes to it and under it, and a
 * copy of it goes live in its place. The compile half holds the types: `liveVersion` can be null, and an entity that
 * says `writes: false` has no operation on its service.
 */
async function versionsCheck(app: App): Promise<void> {
  const billing = app.module('billing');
  const { service: versions } = billing.priceListVersion;
  const list = await billing.priceList.service.create({ name: 'Retail' });
  const draft = await versions.create({ priceListId: list.id, currency: 'EUR' });
  const line = await billing.priceListLine.service.create({ priceListVersionId: draft.id, code: 'A1' });

  const first = await versions.publish(draft.id);
  assert(first.number === 1 && first.liveFrom !== null, `publish numbers the draft and puts it in force: ${JSON.stringify(first)}`);
  const refusal = await billing.priceListLine.service.update(line.id, { code: 'B2' }).then(() => null, (err: unknown) => err);
  assert(refusal instanceof ConflictError && refusal.code === 'version_frozen', `a line of a frozen version is refused: ${String(refusal)}`);

  const next = await versions.draftFrom(first.id);
  await billing.priceListLine.service.create({ priceListVersionId: next.id, code: 'C3' });
  await versions.publish(next.id);
  const back = await billing.repositories.priceList.findById(list.id, { with: { liveVersion: { with: { lines: true } } } });
  // @ts-expect-error an owner with nothing in force has no live version, and the type says so
  void back!.liveVersion.id;
  assert(
    back?.liveVersion?.number === 2 && back.liveVersion.lines.map((l) => l.code).sort().join() === 'A1,C3',
    `the owner reads its live version whole: ${JSON.stringify(back)}`,
  );
  // A log of the list (`insert_only`): added once, never changed, and gone with its owner.
  const change = await billing.priceChange.useCases.create.execute({ priceListId: list.id, entry: 1, note: 'opened' });
  const again = await billing.priceChange.service.upsertByNaturalKey({ priceListId: list.id, entry: 1, note: 'rewritten' });
  assert(!again.created && again.row.id === change.id && again.row.note === 'opened', `a row that is there stays as it is: ${JSON.stringify(again)}`);
  const kept = await billing.repositories.priceChange.delete(change.id).then(() => null, (err: unknown) => err);
  assert(kept instanceof ConflictError && kept.code === 'insert_only', `a row of a log is not deleted: ${String(kept)}`);
  // @ts-expect-error rows are only ever added, so there is no update use case
  void billing.priceChange.useCases.update;

  await billing.priceList.service.delete(list.id);
  assert((await versions.findById(first.id)) === null, 'an owner is deleted with its versions, frozen or not');

  const { service: surveys } = billing.surveyVersion;
  // @ts-expect-error `generate: { writes: false }`: only an engine publishes this one, through its repository
  void surveys.publish;
  void billing.repositories.surveyVersion.publish;
}

/**
 * The same CRUD through the commands table (H-1): each result, and each refusal with the body the Nest target answers
 * it with.
 */
async function commandsCheck(app: App): Promise<void> {
  const command = (name: string) => {
    const c = commandNamed(name);
    assert(c, `COMMANDS has '${name}': ${COMMANDS.map((x) => x.name).join(', ')}`);
    return c!;
  };
  const call = (name: string, input: unknown) => invokeCommand(command(name), app, input, {});
  const refusalOf = async (name: string, input: unknown) => {
    const out = await call(name, input);
    assert(!out.ok, `${name} is refused: ${JSON.stringify(out)}`);
    return out.ok ? fail() : out.refusal;
  };
  const fail = (): never => {
    throw new Error('crud-check: unreachable');
  };

  assert(command('account create').effect === 'side-effect', 'create is a side-effect command');
  assert(command('account update').effect === 'idempotent', 'update is idempotent');
  assert(command('account list').effect === 'read', 'list reads');

  const created = await call('account create', { name: 'Initech', status: 'active' });
  assert(created.ok, `account create runs: ${JSON.stringify(created)}`);
  const account = (created as { ok: true; result: { id: string; name: string } }).result;

  const found = await call('account find', { id: account.id });
  assert(found.ok && (found.result as { name: string }).name === 'Initech', 'account find reads it back');

  const listed = await call('account list', { pageSize: '5' });
  assert(listed.ok && Array.isArray((listed.result as { items: unknown[] }).items), 'account list pages');

  const searched = await call('account search', { status: 'active' });
  assert(
    searched.ok && (searched.result as { items: Array<{ id: string }> }).items.some((a) => a.id === account.id),
    'account search filters',
  );

  const bad = await refusalOf('account create', { status: 'active' });
  assert(bad.reason === 'invalid-input', `a body without name is invalid-input: ${bad.reason}`);
  const badBody = bad.data as { statusCode: number; message: string; issues: Array<{ path: string }> };
  assert(
    badBody.statusCode === 400 && badBody.message === 'Validation failed' && badBody.issues.some((i) => i.path === 'name'),
    `the invalid-input body is the validation pipe's: ${JSON.stringify(badBody)}`,
  );

  const include = await refusalOf('account find', { id: account.id, include: 'contacts' });
  assert(include.reason === 'include-not-allowed', `an include no allowlist names is refused: ${include.reason}`);
  assert(
    JSON.stringify(include.data) ===
      JSON.stringify({ statusCode: 400, error: 'Bad Request', code: 'include_not_allowed', path: 'contacts', message: "include not allowed: 'contacts'" }),
    `the include refusal's body is the Nest controller's: ${JSON.stringify(include.data)}`,
  );

  const missing = '00000000-0000-4000-8000-000000000000';
  const notFound = await refusalOf('account update', { id: missing, name: 'x' });
  assert(notFound.reason === 'not-found', `an update of a missing row is not-found: ${notFound.reason}`);
  assert(
    JSON.stringify(notFound.data) === JSON.stringify({ message: `Account ${missing} not found`, error: 'Not Found', statusCode: 404 }),
    `the not-found body is Nest's: ${JSON.stringify(notFound.data)}`,
  );
  const findMissing = await refusalOf('account find', { id: missing });
  assert(findMissing.reason === 'not-found', `a find of a missing row is not-found: ${findMissing.reason}`);

  const orphan = await refusalOf('contact create', { email: 'o@x.test', accountId: missing });
  assert(orphan.reason === 'foreign-key-violation', `a contact on a missing account is refused: ${orphan.reason}`);
  assert((orphan.data as { statusCode: number }).statusCode === 422, 'its body is the 422 constraint body');

  const contact = await call('contact create', { email: 'c@initech.test', accountId: account.id });
  assert(contact.ok, `contact create runs: ${JSON.stringify(contact)}`);
  const referenced = await refusalOf('account delete', { id: account.id });
  assert(referenced.reason === 'still-referenced', `deleting a referenced account is refused: ${referenced.reason}`);

  const contactId = (contact as { ok: true; result: { id: string } }).result.id;
  assert((await call('contact delete', { id: contactId })).ok, 'contact delete runs');
  assert((await call('account delete', { id: account.id })).ok, 'account delete runs');
}

type Row = { externalId: string; name: string };

/**
 * One integration run (S-3) on the \`integration\` system's substrate: the Postgres cursor store and run recorder, the
 * default differ. The change source and the sink are stand-ins (the generated ones come with the adapters). A person
 * starts it, and it works as the app itself in the workspace it names (ACCESS-2b-1), so that is where its rows are.
 */
async function integrationCheck(app: App): Promise<void> {
  const integration = app.system('integration');
  const { db } = app.system('database');
  const reminders = app.module('billing').reminder.useCases;
  const [subscription] = await db
    .insert(integrationSubscriptions)
    .values({ connectionId: 'smoke', adapter: 'smoke', domain: 'account', tenantId: WORKSPACE })
    .returning({ id: integrationSubscriptions.id });
  const changes: Change<Row>[] = [
    { externalId: 'x-1', operation: 'created', record: { externalId: 'x-1', name: 'One' }, cursor: { at: 1 }, source: 'poll' },
    { externalId: 'x-2', operation: 'created', record: { externalId: 'x-2', name: 'Two' }, cursor: { at: 2 }, source: 'poll' },
  ];
  const source: IChangeSource<Row> = {
    label: 'smoke',
    async *listChanges() {
      yield* changes;
    },
  };
  const saved = new Map<string, Row>();
  const sink: IIntegrationSink<Row> = {
    compares: { externalId: 'not_compared', name: 'value' },
    findByExternalId: async (_userId, externalId) => {
      const record = saved.get(externalId);
      return record === undefined ? null : { record, deleted: null };
    },
    upsertByExternalId: async (_userId, record) => {
      await reminders.create.execute({ body: `from ${record.externalId}` });
      permissions.require('reminder.create');
      saved.set(record.externalId, record);
      return { id: record.externalId, saved: record };
    },
    deleteByExternalId: async () => null,
  };
  const runner = new IntegrationRunner<Row>({ ...integration, source, sink });
  const result = await runner.execute({
    subscription: { id: subscription!.id, domain: 'account' },
    userId: 'smoke',
    provider: 'smoke',
    direction: 'inbound',
    action: 'poll',
    tenantId: WORKSPACE,
  });
  assert(result.status === 'success' && result.recordsProcessed === 2, `the run processes both changes: ${JSON.stringify(result)}`);
  assert(saved.size === 2, 'the sink receives both records');
  const written = await app.system('access').runAs({ ...PERSON, tenantId: WORKSPACE }, () => app.module('billing').reminder.service.list());
  assert(
    JSON.stringify(written.map((r) => [r.body, r.workspaceId]).sort()) === JSON.stringify([['from x-1', WORKSPACE], ['from x-2', WORKSPACE]]),
    `the run's rows are in the workspace it names: ${JSON.stringify(written)}`,
  );
  const [run] = await db.select().from(integrationRuns).where(eq(integrationRuns.id, result.runId));
  assert(run?.status === 'success' && run.recordsProcessed === 2, `the run recorder logs the run: ${JSON.stringify(run)}`);
  assert(
    JSON.stringify(await integration.cursors.get(subscription!.id, WORKSPACE)) === JSON.stringify({ at: 2 }),
    'the cursor store keeps the last cursor',
  );
}

const refusalOf = (outcome: RequesterOutcome): string | null => ('refusal' in outcome ? outcome.refusal.reason : null);
const rolesOf = (outcome: RequesterOutcome): string => ('requester' in outcome ? (outcome.requester.roles ?? ['absent']).join() : 'refused');

async function until(what: string, ok: () => Promise<boolean>, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
    if (await ok()) return;
  }
  throw new Error(`crud-check: ${what} (waited ${ms} ms)`);
}

async function refusedWith(kind: new (...a: never[]) => Error, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (err) {
    return err instanceof kind;
  }
}

/**
 * Adds people as the app itself, as a sign-in does: `user.create` is granted to the role `system`, and to nobody who signs
 * in (ACCESS-2c-2). A person belongs to no tenant, so the work names none.
 */
const addPeople = (app: App, names: string[], stamp: number) =>
  app.system('access').runAs(systemActor(null), () =>
    Promise.all(names.map((n) => app.module('identity').user.useCases.create.execute({ email: `${n}-${stamp}@smoke.test`, displayName: n }))),
  );

/**
 * Identity (ID-1) on the `requester` system and the `workspaces` module: the requester port's four outcomes, the
 * workspace operations and their rules, and the Postgres cache's two promises — a change made by one app is evicted
 * in another (its own listener, its own cache), and a listener that reconnects clears its cache.
 */
async function identityCheck(app: App, url: string): Promise<void> {
  const workspaces = app.module('workspaces').service;
  const requester = app.system('requester');
  const as = app.system('access').runAs;
  const stamp = Date.now();
  const [a, b, c] = await addPeople(app, ['a', 'b', 'c'], stamp);
  const facts = (who?: string, workspace?: string) =>
    requestFacts('/anything', { 'X-Smoke-Principal': who, 'X-Workspace': workspace });

  assert(refusalOf(await requester.resolve(facts())) === 'unauthenticated', 'no principal is unauthenticated');
  const { workspace, role } = await as({ userId: a!.id, roles: [] }, () =>
    workspaces.createWorkspace({ name: 'Smoke', slug: `smoke-${stamp}` }),
  );
  assert(role === 'owner', 'the creator owns the workspace');
  const asA = await requester.resolve(facts(a!.id, workspace.id));
  assert(
    'requester' in asA && asA.requester.tenantId === workspace.id && rolesOf(asA) === 'owner',
    `the owner resolves in the workspace: ${JSON.stringify(asA)}`,
  );
  const ownerA = (asA as { requester: RequesterContext }).requester;
  const mine = await as({ userId: a!.id, roles: [] }, () => workspaces.listMine());
  assert(mine.some((m) => m.workspace.id === workspace.id && m.role === 'owner'), 'listMine has it, as owner');
  assert(refusalOf(await requester.resolve(facts(a!.id, 'not-an-id'))) === 'bad-workspace', 'a malformed workspace is refused');
  assert(refusalOf(await requester.resolve(facts(c!.id, workspace.id))) === 'not-a-member', 'a non-member is refused');

  // Work with no request that acts for a person: the same check, by ids (ACCESS-2b-1).
  const job = { principalId: a!.id, workspaceId: workspace.id };
  const acting = await requester.runAs(job, async () => [requireRequester().userId, requireRequester().tenantId, (await workspaces.listMine()).length]);
  assert(JSON.stringify(acting) === JSON.stringify([a!.id, workspace.id, 1]), `a job's step acts for the owner: ${JSON.stringify(acting)}`);
  assert(await refusedWith(ForbiddenError, () => requester.runAs({ ...job, principalId: c!.id }, () => workspaces.listMine())), 'and for a stranger it is refused');

  await as(ownerA, () => workspaces.addMember({ userId: b!.id, role: 'member' }));
  assert(rolesOf(await requester.resolve(facts(b!.id, workspace.id))) === 'member', 'an added user resolves as member');
  assert(rolesOf(await requester.resolve(facts(b!.id))) === '', 'in no workspace, a user has no role, and it is said');
  const memberB = { userId: b!.id, tenantId: workspace.id, roles: ['member'] };
  // A role nobody read is a ForbiddenError too (`role_unresolved`), so say which refusal this is.
  const notAMembersJob = await as(memberB, () => workspaces.addMember({ userId: c!.id, role: 'member' })).catch((err: unknown) => err);
  assert(
    notAMembersJob instanceof ForbiddenError && notAMembersJob.code !== 'role_unresolved' && notAMembersJob.message.includes("can't add members"),
    `a member may not add members: ${String(notAMembersJob)}`,
  );
  await as(ownerA, () => workspaces.changeRole({ userId: b!.id, role: 'admin' }));
  assert(rolesOf(await requester.resolve(facts(b!.id, workspace.id))) === 'admin', 'a role change is seen at once by the app that made it');
  assert(
    await refusedWith(ConflictError, () => as(ownerA, () => workspaces.changeRole({ userId: a!.id, role: 'member' }))),
    'the last owner may not be demoted',
  );
  assert(
    await refusedWith(ConflictError, () => as(ownerA, () => workspaces.removeMember({ userId: a!.id }))),
    'the last owner may not leave',
  );

  // A second app: its own pool, listener and cache. It caches B, the first app removes B, the second hears it.
  const other = composeApp({ databaseUrl: url });
  await other.start();
  try {
    const otherRequester = other.system('requester');
    const otherCache = otherRequester.cache as PostgresRequesterCache;
    await until('the second app\'s listener connects', async () => otherCache.caching);
    assert(rolesOf(await otherRequester.resolve(facts(b!.id, workspace.id))) === 'admin', 'the second app sees B as admin');
    assert(otherCache.size > 0, 'the second app cached the membership');
    await as(ownerA, () => workspaces.removeMember({ userId: b!.id }));
    await until(
      'the second app refuses B after the first removed it',
      async () => refusalOf(await otherRequester.resolve(facts(b!.id, workspace.id))) === 'not-a-member',
    );

    // Reconnect, on a cache whose listener waits 2 s before reconnecting (its test seam, `options.listener`), so the
    // window is certain: C is cached; its listener's backend is ended; C's membership is removed with its notification
    // while nobody listens; after the listener is back, C must be refused. Only a drop that clears (or a connect that
    // clears) makes that so.
    await as(ownerA, () => workspaces.addMember({ userId: c!.id, role: 'member' }));
    const { db } = app.system('database');
    const membershipRows = app.module('identity').repositories.membership;
    const pool = listenerPoolOf(db, 'identity-smoke', 'no pool')!;
    const slow = new PostgresRequesterCache(
      {
        db,
        lookup: async ({ principalId, workspaceId }) =>
          (await membershipRows.findByWorkspaceIdAndUserId(workspaceId, principalId))?.role ?? null,
      },
      {
        listener: (hooks) =>
          new PgNotifyListener({ channel: IDENTITY_REQUESTER_CHANNEL, pool, label: 'identity-smoke', backoffMinMs: 2000, ...hooks }),
      },
    );
    await slow.start();
    try {
      const cKey = { principalId: c!.id, workspaceId: workspace.id };
      await until('the slow cache\'s listener connects', async () => slow.caching);
      assert((await slow.role(cKey)) === 'member' && slow.size === 1, 'the slow cache caches C');
      await db.execute(sql`select pg_terminate_backend(pid, 5000) from pg_stat_activity where application_name = 'pg-notify:identity-smoke'`);
      await until('the slow cache\'s listener drops', async () => !slow.caching);
      await db.transaction(async (tx) => {
        await tx.delete(memberships).where(and(eq(memberships.workspaceId, workspace.id), eq(memberships.userId, c!.id)));
        await tx.execute(sql`select pg_notify(${IDENTITY_REQUESTER_CHANNEL}, ${`${c!.id}:${workspace.id}`})`);
      });
      await until('the slow cache\'s listener reconnects', async () => slow.caching, 10_000);
      assert((await slow.role(cKey)) === null, 'a membership removed while the listener was down is not served after it reconnects');
    } finally {
      await slow.stop();
    }
  } finally {
    await other.stop();
  }
}

/**
 * The workspace operations through the commands table (ID-1b), as a way in runs them: the requester resolved from the
 * request, then the command inside it. Each refusal comes back with its reason and the Nest body's status, never a throw.
 */
async function workspaceCommandsCheck(app: App): Promise<void> {
  const requester = app.system('requester');
  const stamp = Date.now();
  const [d, e] = await addPeople(app, ['d', 'e'], stamp);
  const run = (name: string, input: unknown) => {
    const command = commandNamed(name);
    assert(command, `COMMANDS has '${name}': ${COMMANDS.map((x) => x.name).join(', ')}`);
    return invokeCommand(command!, app, input, {});
  };
  /** A request from `who` in `workspace`: resolved by the requester port, then the command runs inside it. */
  const as = async (who: string, workspace: string | undefined, name: string, input: unknown) => {
    const resolved = await requester.resolve(requestFacts('/anything', { 'X-Smoke-Principal': who, 'X-Workspace': workspace }));
    assert('requester' in resolved, `${who} resolves: ${JSON.stringify(resolved)}`);
    return app.system('access').runAs((resolved as { requester: RequesterContext }).requester, () => run(name, input));
  };
  const refused = (out: Awaited<ReturnType<typeof run>>, reason: string, status: number, what: string) => {
    assert(
      !out.ok && out.refusal.reason === reason && out.refusal.data?.statusCode === status && out.refusal.instead.length > 0,
      `${what}: ${reason} (${status}): ${JSON.stringify(out)}`,
    );
  };

  // The table keeps each one's HTTP binding through its re-targeting, typed (an HTTP layer mounts it from there).
  const http = commandNamed('membership change-role')?.http;
  assert(http?.verb === 'PATCH' && http.path === '/memberships/:userId', `the table keeps the HTTP binding: ${JSON.stringify(http)}`);
  // The project's own limits: the fixture's workspace.yaml (slug max_length 64).
  const tooLong = await as(d!.id, undefined, 'workspace create', { name: 'Long', slug: 's'.repeat(65) });
  assert(!tooLong.ok && tooLong.refusal.reason === 'invalid-input', `a slug over workspace.yaml's limit is invalid-input: ${JSON.stringify(tooLong)}`);

  const slug = `cmd-${stamp}`;
  const created = await as(d!.id, undefined, 'workspace create', { name: 'Commands', slug });
  assert(created.ok && (created.result as { role: string }).role === 'owner', `workspace create makes D the owner: ${JSON.stringify(created)}`);
  const ws = (created as { result: { workspace: { id: string } } }).result.workspace.id;
  refused(await as(d!.id, undefined, 'workspace create', { name: 'Again', slug }), 'unique-violation', 409, 'a taken slug');
  // A boundary that set no user (the port itself refuses an unsigned request before any command runs).
  const nobody = await app.system('access').runAs({}, () => run('workspace create', { name: 'Nobody', slug: `none-${stamp}` }));
  refused(nobody, 'unauthenticated', 401, 'nobody signed in');

  const added = await as(d!.id, ws, 'membership add', { userId: e!.id, role: 'member' });
  assert(added.ok, `membership add adds E: ${JSON.stringify(added)}`);
  refused(await as(d!.id, ws, 'membership add', { userId: e!.id, role: 'member' }), 'conflict', 409, 'adding E twice');
  refused(await as(e!.id, ws, 'membership add', { userId: d!.id, role: 'admin' }), 'forbidden', 403, 'a member adding');
  refused(await as(d!.id, ws, 'membership change-role', { userId: d!.id, role: 'member' }), 'conflict', 409, 'demoting the last owner');
  const badRole = await as(d!.id, ws, 'membership add', { userId: e!.id, role: 'boss' });
  assert(!badRole.ok && badRole.refusal.reason === 'invalid-input', `a role that isn't one is invalid-input: ${JSON.stringify(badRole)}`);

  const changed = await as(d!.id, ws, 'membership change-role', { userId: e!.id, role: 'admin' });
  assert(changed.ok && (changed.result as { role: string }).role === 'admin', `membership change-role makes E an admin: ${JSON.stringify(changed)}`);
  const mine = await as(e!.id, ws, 'workspace list-mine', {});
  assert(
    mine.ok && (mine.result as Array<{ workspace: { id: string }; role: string }>).some((m) => m.workspace.id === ws && m.role === 'admin'),
    `workspace list-mine shows E's role: ${JSON.stringify(mine)}`,
  );

  assert((await as(d!.id, ws, 'membership remove', { userId: e!.id })).ok, 'membership remove removes E');
  refused(await as(d!.id, ws, 'membership remove', { userId: e!.id }), 'not-found', 404, 'removing E twice');
  const gone = await requester.resolve(requestFacts('/anything', { 'X-Smoke-Principal': e!.id, 'X-Workspace': ws }));
  assert(refusalOf(gone) === 'not-a-member', `a removed member is refused at once: ${JSON.stringify(gone)}`);
}

/** A provider's refresh strategy, as an author writes one: the token endpoint is stubbed (`fetch`), the store is real. */
class SmokeOAuthStrategy extends OAuth2RefreshStrategy {
  protected readonly provider = 'smoke';
  protected readonly defaultExpiresInSec = 3600;
  protected tokenEndpoint(): string {
    return 'https://smoke.invalid/token';
  }
  protected refreshBodyExtras(): Record<string, string> {
    return { client_id: 'smoke' };
  }
  protected parseRefreshResponse(raw: unknown): ParsedRefreshResponse {
    const r = raw as { access_token: string; refresh_token?: string; expires_in?: number };
    return { accessToken: r.access_token, refreshToken: r.refresh_token, expiresInSec: r.expires_in };
  }
  protected buildCredentials(accessToken: string): AuthCredentials {
    return { accessToken };
  }
}

/**
 * Auth (S-2) on the `auth` and `connections` systems: an OAuth connect is finished once, by the browser that started it
 * (AUTH-1, the calls an OAuth route makes) and by nobody else signed in there, over the state table in Postgres, which keeps
 * the tenant it was started in; a grant is stored
 * encrypted and read back decrypted; a refresh through a strategy built on the store's reader and writer persists the
 * rotated tokens; the callback URL is the redirect base's. A connection belongs to a user (USER-1): the store writes it as
 * somebody, another user can't reach it, and the refresh runs as a job does.
 */
async function authCheck(app: App): Promise<void> {
  const auth = app.system('auth');
  const store = app.system('connections');
  const { db } = app.system('database');
  const { runAs } = app.system('access');
  const userId = '00000000-0000-4000-8000-000000000002';
  const smoke = { provider: 'smoke', callbackUrl: auth.callbackUrl('smoke') };
  const connect = async () => {
    const { state, setCookie } = await startOAuthConnect(auth.oauthState, { ...smoke, userId, redirect: '/settings' });
    return { state, cookies: setCookie.split(';')[0]! };
  };
  const refusal = (state: string, cookies?: string): Promise<unknown> =>
    finishOAuthConnect(auth.oauthState, { ...smoke, state, cookies }).then(
      () => 'finished',
      (err: unknown) => (isAppError(err) ? err.code : err),
    );
  const own = await connect();
  const [kept] = await db.select().from(authOAuthState).where(eq(authOAuthState.state, own.state));
  assert(/^[0-9a-f]{64}$/.test(kept?.browserKeyHash ?? ''), "the state's row has the hash of the browser's key");
  const finished = await finishOAuthConnect(auth.oauthState, { ...smoke, ...own });
  assert(finished.userId === userId && finished.redirect === '/settings', 'the browser that started a connect finishes it');
  assert((await refusal(own.state, own.cookies)) === 'oauth_connect_refused', 'a connect is finished once');
  const sentOn = await connect();
  assert((await refusal(sentOn.state)) === 'oauth_connect_refused', 'another browser is refused');
  assert((await refusal(sentOn.state, sentOn.cookies)) === 'oauth_connect_refused', 'and the refusal uses the state up');
  const shared = await connect();
  const other = { userId: '00000000-0000-4000-8000-000000000003' };
  assert(
    (await runAs(other, () => refusal(shared.state, shared.cookies))) === 'oauth_connect_refused',
    'somebody else who is signed in to that browser by then is refused',
  );
  for (const tenantId of [undefined, null, 'workspace-1']) {
    const started = await runAs({ userId, tenantId }, connect);
    const back = () => finishOAuthConnect(auth.oauthState, { ...smoke, ...started });
    const { storeAs } = await runAs({ tenantId: 'workspace-2' }, back);
    assert(
      storeAs.userId === userId && storeAs.tenantId === tenantId,
      `a connect started in ${tenantId} is saved in it, whatever the callback's request names: ${JSON.stringify(storeAs)}`,
    );
  }
  assert(
    auth.callbackUrl('smoke') === 'http://localhost:3000/auth/smoke/callback',
    `the callback URL is the redirect base's: ${auth.callbackUrl('smoke')}`,
  );

  const grant = () =>
    store.grantSink.createOrUpdateFromOAuthGrant({ userId, provider: 'smoke', accessToken: 'a1', refreshToken: 'r1' });
  let unscoped: unknown;
  try {
    await grant();
  } catch (err) {
    unscoped = err;
  }
  assert(String(unscoped).includes('No requester context active'), `a grant with no requester is refused: ${unscoped}`);
  const asOwner = <T>(fn: () => Promise<T>) => runAs({ userId }, fn);
  await runAs(finished.storeAs, grant);
  const row = await asOwner(() => store.connections.findByUserAndProvider(userId, 'smoke'));
  assert(row?.accessToken === 'a1' && row.refreshToken === 'r1', 'the grant reads back decrypted');
  const [raw] = await asOwner(async () => db.select().from(connections).where(eq(connections.id, row!.id)));
  assert(raw?.accessTokenEncrypted && raw.accessTokenEncrypted !== 'a1', 'the stored token is ciphertext');

  const calls: string[] = [];
  const strategy = new SmokeOAuthStrategy({
    connectionReader: store.reader,
    tokenWriter: store.tokenWriter,
    fetch: async (_url, init) => {
      calls.push(String(init?.body));
      return new Response(JSON.stringify({ access_token: 'a2', refresh_token: 'r2', expires_in: 60 }), { status: 200 });
    },
  });
  await runAs(other, async () => {
    assert((await store.connections.findByUserAndProvider(userId, 'smoke')) === null, "another user can't read a connection");
    assert((await store.reader.findByIdDecrypted(row!.id)) === null, "another user can't call out with its tokens");
  });
  // ACCESS-2c-2: a page of connected accounts is a person's, so the facade asks for the two things it does. Whose accounts
  // they reach is still the scope's answer: another user's id names no row, whatever they hold.
  const holding = <T>(who: string, holds: Permission[], fn: () => Promise<T>) => asActor({ userId: who, holds }, fn);
  const asks: [Permission, () => Promise<unknown>][] = [
    ['connection.read', () => store.connections.listByUser(userId)],
    ['connection.disconnect', () => store.connections.disconnect(row!.id)],
  ];
  for (const [permission, call] of asks) {
    const refused = await holding(userId, [], call).then(() => 'done', (err: unknown) => (err instanceof ForbiddenError ? err.details?.['permission'] : err));
    assert(refused === permission, `their own accounts, without ${permission}: ${String(refused)}`);
  }
  await holding(other.userId, ['connection.read', 'connection.disconnect'], async () => {
    assert((await store.connections.listByUser(userId)).length === 0, "another user can't list a user's connections");
    await store.connections.disconnect(row!.id);
  });
  assert((await asOwner(() => store.reader.findByIdDecrypted(row!.id)))?.accessToken === 'a1', "nor disconnect it");
  const asJob = <T>(fn: () => Promise<T>) => runAs(systemActor(undefined), fn);
  const creds = await asJob(() => strategy.resolve(row!.id));
  assert(creds.accessToken === 'a2' && calls.length === 1 && calls[0]!.includes('refresh_token=r1'), 'an expired grant refreshes');
  const after = await asJob(() => store.reader.findByIdDecrypted(row!.id));
  assert(after?.accessToken === 'a2' && after.refreshToken === 'r2', 'the refreshed and rotated tokens are persisted');
  await holding(userId, [], () => store.tokenWriter.persistRefresh({ connectionId: row!.id, accessToken: 'a3', refreshToken: 'r3', expiresAt: new Date(Date.now() + 3_600_000) }));
  assert((await asJob(() => store.reader.findByIdDecrypted(row!.id)))?.accessToken === 'a3', 'a token refreshed inside a request of somebody who holds nothing is saved');
  await holding(userId, ['connection.disconnect'], () => store.connections.disconnect(row!.id));
  await asOwner(async () => db.delete(connections).where(eq(connections.id, row!.id)));
}

if (import.meta.main) {
  const url = process.argv[2];
  if (!url) throw new Error('usage: bun src/crud-check.ts <postgres url> | --openapi');
  await openApiCheck();
  if (url !== '--openapi') await crudCheck(url);
  console.log('crud-check: OK');
}
