/**
 * SYNC-DELETE-1: the warning about synced rows that a delete at the source really deletes (`validateSyncDeletes`).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'bun:test';
import { stringify } from 'yaml';

import { analyzeDomain } from '../../index';
import { validateSyncDeletes } from '../../parser/validate-sync-deletes';
import { definitionsOf, parseRaw, type RawYaml } from './inheritance-family';

const text = { type: 'string' };

const synced = (name: string, over: RawYaml extends infer R ? Partial<R> : never = {}): RawYaml =>
	({ entity: { name, plural: `${name}s`, pattern: 'Integrated' }, fields: { name: text }, ...over }) as RawYaml;

const belongsTo = (target: string, extra: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...extra });

const holder = (relationships: object, name = 'note'): RawYaml =>
	({ entity: { name, plural: `${name}s` }, fields: { name: text }, relationships }) as RawYaml;

function messages(raws: RawYaml[], junctions: { name: string; between: [string, string] }[] = [], tenantEntity: string | null = null): string[] {
	const found = validateSyncDeletes(
		raws.map((raw) => parseRaw(raw)),
		{ definitions: definitionsOf(raws), junctions, tenantEntity, tenancyColumn: 'tenant_id', tablePrefix: '' },
	);
	expect(found.every((i) => i.severity === 'warning')).toBe(true);
	return found.map((i) => i.message);
}

const account = () => synced('account');

describe('validateSyncDeletes', () => {
	it('names every reference, key under `fields:`, role and link that says nothing, in one warning', () => {
		const contact = holder({ account: belongsTo('account') }, 'contact');
		const deal = synced('deal', { roles: { seller: { target: 'account', cardinality: 'one' } } } as never);
		const ledger = { entity: { name: 'ledger', plural: 'ledgers' }, fields: { account_id: { type: 'uuid', foreign_key: 'accounts.id' } } } as RawYaml;
		const [message, ...more] = messages([account(), contact, deal, ledger], [{ name: 'deal_account', between: ['deal', 'account'] }]);
		expect(more).toEqual([]);
		expect(message).toContain('account (contact.relationships.account, deal.roles.seller, ledger.fields.account_id.foreign_key, the link deal_account)');
		expect(message).toContain('deal (the link deal_account)');
		expect(message).toContain("A key under 'fields:' has no 'on_delete'");
		expect(message).toContain("A junction link takes no 'on_delete': write it as an entity instead (entities skill, links.md)");
	});

	it.each(['restrict', 'no_action', 'cascade', 'set_null'])('is silent with a written `on_delete: %s`', (onDelete) => {
		const note = holder({ account: belongsTo('account', { on_delete: onDelete, nullable: true }) });
		expect(messages([account(), note])).toEqual([]);
	});

	it.each(['tombstone', 'noop'])('is silent for an entity with `delete: %s`', (value) => {
		const kept = synced('account', { integration: { sink: { delete: value } } } as never);
		expect(messages([kept, holder({ account: belongsTo('account') })])).toEqual([]);
	});

	it('is silent with `soft_delete`, without a sync, and where nothing holds the row', () => {
		const marked = synced('account', { behaviors: ['soft_delete'] } as never);
		expect(messages([marked, holder({ account: belongsTo('account') })])).toEqual([]);
		const local = { entity: { name: 'account', plural: 'accounts' }, fields: { name: text } } as RawYaml;
		expect(messages([local, holder({ account: belongsTo('account') })])).toEqual([]);
		expect(messages([account()])).toEqual([]);
	});

	it('names what holds a child under its synced base', () => {
		const base = synced('account', {
			discriminator: 'kind',
			fields: { name: text, kind: { type: 'enum', choices: ['partner'], required: true } },
		} as never);
		const child = { entity: { name: 'partner', plural: 'partners' }, inherits: 'account', fields: { tier: text } } as RawYaml;
		const [message] = messages([base, child, holder({ partner: belongsTo('partner') })]);
		expect(message).toContain('account (note.relationships.partner)');
	});
});

describe('a delete by one tenant that takes the rows of others', () => {
	// Deleted by the sync alone. What a person can delete too is refused: `validate-shared-deletes.test.ts`.
	const syncOnly = { generate: { writes: false } };
	const account = () => synced('account', syncOnly as never);
	const scoped = (name: string, relationships: object = {}, over: object = {}): RawYaml =>
		({ entity: { name, plural: `${name}s` }, tenant_scoped: true, fields: { name: text }, relationships, ...over }) as RawYaml;
	const cascade = (target: string) => ({ [target]: belongsTo(target, { on_delete: 'cascade' }) });
	const partOf = (target: string, inverse: string) => ({ [target]: { type: 'part_of', target, foreign_key: `${target}_id`, inverse } });

	it('names the shared synced entity and whose rows go, and what to write', () => {
		const found = messages([account(), scoped('deal', cascade('account'))]);
		expect(found).toHaveLength(1);
		expect(found[0]).toContain('the rows of other tenants go with it: account (deal).');
		expect(found[0]).toContain("Write 'on_delete: restrict' or 'set_null' on the reference, or 'soft_delete' or 'integration.sink.delete: tombstone' on the synced entity.");
	});

	it('follows the cascade down: through a shared entity, a part of it, and on under a tenant’s own', () => {
		const folder = holder(cascade('account'), 'folder');
		const line = holder(partOf('account', 'lines'), 'line');
		const raws = [account(), folder, line, scoped('memo', cascade('folder')), scoped('tick', cascade('line')), scoped('scan', partOf('memo', 'scans'))];
		expect(messages(raws)).toEqual([expect.stringContaining('account (memo through folder, tick through line, scan through memo through folder).')]);
	});

	it('goes through a family: a kind of the synced base, and a role that cascades', () => {
		const base = synced('account', { ...syncOnly, discriminator: 'kind', fields: { name: text, kind: { type: 'enum', choices: ['partner'], required: true } } } as never);
		const partner = { entity: { name: 'partner', plural: 'partners' }, inherits: 'account', fields: { tier: text } } as RawYaml;
		const deal = scoped('deal', {}, { roles: { seller: { target: 'account', cardinality: 'one', on_delete: 'cascade' } } });
		expect(messages([base, partner, scoped('note', cascade('partner')), deal])).toEqual([expect.stringContaining('account (deal, note through partner).')]);
	});

	it('counts a kind whose base is a tenant’s, and that base', () => {
		const base = scoped('thing', {}, { discriminator: 'kind', fields: { name: text, kind: { type: 'enum', choices: ['tool'], required: true } } });
		const tool = { entity: { name: 'tool', plural: 'tools' }, inherits: 'thing', fields: { size: text }, relationships: cascade('account') } as RawYaml;
		expect(messages([account(), base, tool])).toEqual([expect.stringContaining('account (tool, thing through tool).')]);
	});

	it('ends where a cascade goes in a circle', () => {
		const folder = holder({ ...cascade('account'), parent: belongsTo('folder', { foreign_key: 'parent_id', on_delete: 'cascade', nullable: true }) }, 'folder');
		const circle = synced('account', { ...syncOnly, relationships: cascade('folder') } as never);
		expect(messages([circle, folder, scoped('memo', cascade('folder'))])).toEqual([expect.stringContaining('account (memo through folder).')]);
	});

	it.each(['restrict', 'set_null', 'no_action'])('is silent, and goes no further, at `on_delete: %s`', (onDelete) => {
		const kept = (target: string) => ({ [target]: belongsTo(target, { on_delete: onDelete, nullable: true }) });
		expect(messages([account(), scoped('deal', kept('account'))])).toEqual([]);
		expect(messages([account(), holder(kept('account'), 'folder'), scoped('memo', cascade('folder'))])).toEqual([]);
	});

	it('is silent for a synced entity that is a tenant’s, or the tenant itself, and in an app without tenants', () => {
		expect(messages([synced('account', { ...syncOnly, tenant_scoped: true } as never), scoped('deal', cascade('account'))])).toEqual([]);
		const household = synced('household', syncOnly as never);
		const member = scoped('member', cascade('household'));
		expect(messages([household, member], [], 'household')).toEqual([]);
		expect(messages([account(), holder(cascade('account'), 'deal')])).toEqual([]);
	});

	it('names the tenant itself, where a shared entity takes it along', () => {
		const household = holder(cascade('account'), 'household');
		expect(messages([account(), household], [], 'household')).toEqual([expect.stringContaining('account (household).')]);
	});

	it.each([{ behaviors: ['soft_delete'] }, { integration: { sink: { delete: 'tombstone' } } }, { integration: { sink: { delete: 'noop' } } }])('is silent with %j', (over) => {
		expect(messages([synced('account', { ...syncOnly, ...over } as never), scoped('deal', cascade('account'))])).toEqual([]);
	});
});

describe('a written `delete` that `soft_delete` rules out', () => {
	const sink = (value: string) => ({ integration: { sink: { delete: value } } });
	const errors = (raw: RawYaml) =>
		validateSyncDeletes([parseRaw(raw)], { definitions: definitionsOf([raw]), junctions: [], tenantEntity: null, tenancyColumn: 'tenant_id', tablePrefix: '' }).map((i) => `${i.severity} ${i.message}`);

	it('refuses `soft` without it, synced or not', () => {
		expect(errors(synced('account', sink('soft') as never))).toEqual([expect.stringContaining("error 'account': integration.sink.delete: 'soft' marks the row")]);
		const local = { entity: { name: 'account', plural: 'accounts' }, fields: { name: text }, ...sink('soft') } as never;
		expect(errors(local)).toHaveLength(1);
	});

	it('refuses `hard` with it', () => {
		const marked = synced('account', { behaviors: ['soft_delete'], ...sink('hard') } as never);
		expect(errors(marked)).toEqual([expect.stringContaining("error 'account': integration.sink.delete: 'hard' is refused with 'soft_delete'")]);
	});
});

describe('the warning over a project on disk', () => {
	it('is a warning of the analysis', async () => {
		const root = mkdtempSync(path.join(tmpdir(), 'sync-deletes-'));
		for (const raw of [account(), holder({ account: belongsTo('account') })]) {
			writeFileSync(path.join(root, `${raw.entity.name}.yaml`), stringify(raw));
		}
		try {
			const { issues } = await analyzeDomain(root, { nonEntityDirs: [] });
			expect(issues.filter((i) => i.type === 'sync_delete_refused').map((i) => i.severity)).toEqual(['warning']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
