/**
 * What the model leaves out (HIDDEN-1): what `outputColumns` does is in none of its lists, but for the tenant column
 * codegen adds, which leaves `fields` only: the tenant filter reads it from the column lists. An
 * encrypted column never leaves the app (USER-1), so it is in none of them either, in a closed entity too.
 *
 * The emitted `model.ts` is loaded and queried through the installed package. No database: the SQL is caught.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { QueryApplicationService, tenantScope, type AggregateModel } from '@pattern-stack/query-surface';
import { drizzle } from 'drizzle-orm/pg-proxy';

import { emitSemanticModel, loadSemanticEmitContext } from '../../../emitters/semantic/index';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const root = mkdtempSync(join(tmpdir(), 'sem-hidden-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ENTITIES: Record<string, string> = {
	account: `
entity: { name: account, plural: accounts, table: accounts }
tenant_scoped: true
behaviors: [external_id_tracking]
fields:
  name: { type: string, required: true, role: dimension }
  region: { type: string, required: true }
relationships:
  contacts: { type: has_many, target: contact, foreign_key: account_id }
`,
	// Declares a measure over a column that stays inside; and copies its account's region (`match:`).
	contact: `
entity: { name: contact, plural: contacts, table: contacts }
tenant_scoped: true
behaviors: [external_id_tracking]
fields:
  name: { type: string, required: true, role: dimension }
  code_encrypted: { type: string, role: measure, agg: count_distinct, additivity: non }
  score: { type: integer, role: measure, agg: sum, additivity: additive }
relationships:
  account: { type: belongs_to, target: account, foreign_key: account_id, match: { region: region } }
  visits: { type: has_many, target: visit, foreign_key: contact_id }
`,
	visit: `
entity: { name: visit, plural: visits, table: visits }
tenant_scoped: true
fields:
  minutes: { type: integer, role: measure, agg: sum, additivity: additive }
relationships:
  contact: { type: belongs_to, target: contact, foreign_key: contact_id }
`,
	// Declares its tenant column, so an answer holds it.
	team: `
entity: { name: team, plural: teams, table: teams }
tenant_scoped: true
fields:
  name: { type: string, required: true }
  tenant_id: { type: uuid, required: true }
`,
	secret: `
entity: { name: secret, plural: secrets, table: secrets }
tenant_scoped: true
api: false
fields:
  label: { type: string, required: true }
  uses: { type: integer, role: measure, agg: sum, additivity: additive }
  token_encrypted: { type: string, required: true }
`,
};

const JUNCTION = `
pattern: Junction
between: [contact, team]
fields:
  note: { type: string }
  code_encrypted: { type: string }
`;

const SCHEMA = `import { integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
const tracked = () => ({ externalId: text('external_id'), provider: text('provider'), providerMetadata: jsonb('provider_metadata') });
const own = () => ({ id: uuid('id').primaryKey(), tenantId: uuid('tenant_id') });
export const accounts = pgTable('accounts', { ...own(), name: text('name'), region: text('region'), ...tracked() });
export const contacts = pgTable('contacts', { ...own(), name: text('name'), score: integer('score'), accountId: uuid('account_id'), region: text('region'), ...tracked() });
export const visits = pgTable('visits', { ...own(), minutes: integer('minutes'), contactId: uuid('contact_id') });
export const teams = pgTable('teams', { ...own(), name: text('name') });
export const secrets = pgTable('secrets', { ...own(), label: text('label'), uses: integer('uses'), tokenEncrypted: text('token_encrypted') });
export const contactTeams = pgTable('contact_teams', { contactId: uuid('contact_id'), teamId: uuid('team_id'), note: text('note'), codeEncrypted: text('code_encrypted') });
`;

let source: string;
let warnings: readonly string[];
let model: AggregateModel;

beforeAll(async () => {
	symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'));
	const entitiesDir = join(root, 'entities');
	mkdirSync(entitiesDir);
	for (const [name, yaml] of Object.entries(ENTITIES)) writeFileSync(join(entitiesDir, `${name}.yaml`), yaml);
	mkdirSync(join(root, 'junctions'));
	writeFileSync(join(root, 'junctions', 'contact_team.yaml'), JUNCTION);
	const loaded = loadSemanticEmitContext(root, null, { entitiesDir });
	if (loaded.skip !== undefined) throw new Error(loaded.skip);
	const emitted = emitSemanticModel(loaded.ctx, loaded.outDir);
	source = emitted.contents['model.ts']!;
	warnings = emitted.warnings;
	writeFileSync(join(loaded.outDir, '../entities-schema.ts'), SCHEMA);
	model = ((await import(join(loaded.outDir, 'model.ts'))) as { buildAggregateModel: () => AggregateModel }).buildAggregateModel();
});

/** The one statement a sum over an entity (contact scores) sends, for a caller of tenant T1. */
async function measured(filter?: Record<string, unknown>, entity = 'contact', on = 'score'): Promise<string> {
	const sent: string[] = [];
	const db = drizzle(async (sql: string, params: unknown[]) => {
		sent.push(`${sql} ${JSON.stringify(params)}`);
		return { rows: [] };
	});
	const service = new QueryApplicationService(db as never, {
		scope: tenantScope({ getTenantId: () => 'T1', column: 'tenant_id' }),
		aggregateModel: async () => model,
	} as never);
	await service.measure(entity as never, { measures: [{ on, agg: 'sum', as: 's' }], ...(filter ? { filter } : {}) } as never);
	return sent[0]!;
}

describe('a column no answer holds is not in the model', () => {
	it("leaves it out of an entity's fields, a declared one included", () => {
		expect(Object.keys(model.analytics.account!.fields).sort()).toEqual(['external_id', 'name', 'region']);
		expect(Object.keys(model.analytics.contact!.fields).sort()).toEqual(['external_id', 'name', 'score']);
	});

	it('says so when the YAML declares a measure over it', () => {
		expect(warnings).toEqual(["contact.code_encrypted: no answer holds this column, so the model leaves out the measure declared on it"]);
	});

	it('leaves it out of the searchable columns', () => {
		expect(model.registry.contact!.searchableColumns as unknown).toEqual(['name']);
	});

	it('leaves it out of the column lists, by property and by database name', () => {
		expect(Object.keys(model.registry.contact!.columns).sort()).toEqual(['accountId', 'externalId', 'id', 'name', 'score', 'tenantId']);
		expect(Object.keys(model.colByDbName.contact!).sort()).toEqual(['account_id', 'external_id', 'id', 'name', 'score', 'tenant_id']);
	});

	it('leaves the parent its own column that a match: copies', () => {
		expect(Object.keys(model.colByDbName.account!)).toContain('region');
	});

	it('leaves a declared tenant column a field', () => {
		expect(Object.keys(model.analytics.team!.fields)).toContain('tenant_id');
	});

	it('leaves an encrypted column out of every list, in a closed entity', () => {
		expect(Object.keys(model.analytics.secret!.fields).sort()).toEqual(['label', 'uses']);
		expect(model.registry.secret!.searchableColumns as unknown).toEqual(['label']);
		expect(Object.keys(model.registry.secret!.columns).sort()).toEqual(['id', 'label', 'tenantId', 'uses']);
		expect(Object.keys(model.colByDbName.secret!).sort()).toEqual(['id', 'label', 'tenant_id', 'uses']);
	});

	it("leaves a link's encrypted column out too", () => {
		expect(Object.keys(model.analytics.contact_team!.fields)).toContain('note');
		expect(Object.keys(model.analytics.contact_team!.fields)).not.toContain('code_encrypted');
		expect(Object.keys(model.registry.contact_team!.columns).sort()).toEqual(['contactId', 'note', 'teamId']);
		expect(Object.keys(model.colByDbName.contact_team!).sort()).toEqual(['contact_id', 'note', 'team_id']);
	});

	it('prints a row only for an entity that has such a column', () => {
		const rows = /const withheld[^{]*\{\n([^}]*)\}/.exec(source)![1]!;
		expect(rows.split('\n').filter(Boolean).map((row) => row.trim())).toEqual([
			"account: ['provider', 'providerMetadata'],",
			"contact: ['codeEncrypted', 'provider', 'providerMetadata', 'region'],",
			"contact_team: ['codeEncrypted'],",
			"secret: ['tokenEncrypted'],",
		]);
	});
});

describe('the model through the query package', () => {
	for (const on of ['code_encrypted', 'provider', 'provider_metadata', 'region', 'account.provider']) {
		it(`refuses a filter on ${on}`, async () => {
			await expect(measured({ on, op: 'eq', value: 'x' })).rejects.toThrow(/unknown column|not queryable/);
		});
	}

	it('refuses a filter on an encrypted column', async () => {
		await expect(measured({ on: 'token_encrypted', op: 'eq', value: 'x' }, 'secret', 'uses')).rejects.toThrow(/unknown column|not queryable/);
		expect(await measured({ on: 'label', op: 'eq', value: 'x' }, 'secret', 'uses')).toContain('"secrets"."tenant_id" = $1');
	});

	it('answers a filter on a column an answer holds', async () => {
		expect(await measured({ on: 'account.region', op: 'eq', value: 'x' })).toContain('"accounts"."region" = ');
	});

	it("still filters by the caller's tenant", async () => {
		expect(await measured()).toBe('select sum("contacts"."score") as "s" from "contacts" where "contacts"."tenant_id" = $1 ["T1"]');
	});

	it("holds a related row to the caller's tenant too, one hop and through a collection", async () => {
		expect(await measured({ on: 'account.name', op: 'eq', value: 'x' })).toContain(
			'left join "accounts" on (("contacts"."account_id" = "accounts"."id") and ("accounts"."tenant_id" = $1))',
		);
		expect(await measured({ on: 'visit.minutes', op: 'eq', value: 1 })).toMatch(
			/exists \(select 1 from "visits" where .* and "visits"."tenant_id" = \$3\)\) \["T1",1,"T1"\]$/,
		);
	});
});
