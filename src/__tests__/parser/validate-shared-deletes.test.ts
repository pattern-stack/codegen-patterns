/**
 * KEY-1: a row that no one tenant owns, deleted by a person, takes no tenant's rows along (`validateSharedDeletes`).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { parse, stringify } from 'yaml';

import { analyzeDomain } from '../../index';
import { writesDisabledBy } from '../../derived/api/entity';
import { definePattern } from '../../patterns/pattern-definition';
import { _unregisterLibraryPatternForTests, registerLibraryPattern } from '../../patterns/registry';
import { validateSharedDeletes } from '../../parser/validate-shared-deletes';
import { validateSyncDeletes } from '../../parser/validate-sync-deletes';
import { loadContext } from '../../cli/shared/context';
import { preflightEntityTargets } from '../../cli/shared/entity-render';
import { listEntityYamls } from '../../utils/find-yaml-files';
import { grantEverything } from '../../../test/_grant-everything';
import { definitionsOf, parseRaw, type RawYaml } from './inheritance-family';

const IDENTITY = path.resolve(import.meta.dir, '../../../examples/identity/definitions/entities/identity');
const PROJECT = { tenancyColumn: 'tenant_id', tablePrefix: '' };
const NO_WRITES = { generate: { writes: false } };
const TENANT = { tenant_scoped: true };
const ALL_WAYS = '(REST, tRPC, MCP, the commands table)';

const entity = (name: string, over: object = {}): RawYaml => ({ entity: { name, plural: `${name}s` }, fields: { name: { type: 'string' } }, ...over }) as RawYaml;
const key = (target: string, over: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...over });
const cascade = (target: string) => ({ relationships: { [target]: key(target, { on_delete: 'cascade' }) } });
const setNull = (target: string) => ({ relationships: { [target]: key(target, { on_delete: 'set_null', nullable: true }) } });
const partOf = (target: string, inverse: string) => ({ relationships: { [target]: key(target, { type: 'part_of', inverse }) } });
const base = (name: string, kinds: string[], over: object = {}) =>
	entity(name, { discriminator: 'kind', fields: { name: { type: 'string' }, kind: { type: 'enum', choices: kinds, required: true } }, ...over });

const issues = (raws: RawYaml[], tenantEntity: string | null = null) => validateSharedDeletes({ definitions: definitionsOf(raws), tenantEntity, ...PROJECT });
const refused = (raws: RawYaml[], tenantEntity: string | null = null): string | undefined => {
	const found = issues(raws, tenantEntity).filter((i) => i.severity === 'error');
	expect(found.length).toBeLessThan(2);
	return found[0]?.message;
};
const warned = (raws: RawYaml[]): string | undefined => issues(raws).find((i) => i.severity === 'warning')?.message;
/** What the refusal lists: each entity with its ways in and what goes along. */
const listed = (raws: RawYaml[], tenantEntity: string | null = null) => refused(raws, tenantEntity)?.match(/what goes along: (.*?)\. On a reference/)?.[1];

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
/** The set as a project: what `entity new` asks of it, and `entity validate`. */
async function project(raws: RawYaml[], config = '') {
	const root = mkdtempSync(path.join(tmpdir(), 'shared-deletes-'));
	roots.push(root);
	const entities = path.join(root, 'entities');
	writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: vendored\npaths:\n  entities: entities\n${config}`);
	mkdirSync(entities);
	for (const raw of raws) writeFileSync(path.join(entities, `${raw.entity.name}.yaml`), stringify(raw));
	grantEverything(root);
	const ctx = await loadContext({ cwd: root, requireConfig: false });
	return {
		preflight: await preflightEntityTargets(ctx, listEntityYamls(entities, [])),
		validate: async (tenancyColumn: string) => (await analyzeDomain(entities, { nonEntityDirs: [], tenancyColumn })).issues,
	};
}

const vendor = (over: object = {}) => entity('vendor', over);
const line = (over: object = {}) => entity('price_line', { ...TENANT, ...cascade('vendor'), ...over });

describe('a person deletes a row that no one tenant owns', () => {
	it('is refused where every tenant’s rows go with it, in one message with the ways in and the ways out', () => {
		expect(refused([vendor(), line()])).toBe(
			"No one tenant owns the rows of these entities, so a person of one tenant deletes a row for all of them, and by 'on_delete: cascade' the rows of the other tenants go with it, with no error. " +
				`Open for deleting, and what goes along: 'vendor' ${ALL_WAYS}: price_line. ` +
				"On a reference along the way, write 'on_delete: restrict': the delete is refused while a row points there. " +
				"Or 'on_delete: set_null' with 'nullable: true': the rows stay, and the delete still empties the reference in every tenant. " +
				"Or add 'soft_delete' to the 'behaviors:' of 'vendor': a deleted row is then only marked. " +
				"Or add 'generate: { writes: false }' to 'vendor': then only the app's own code creates, changes and deletes a row.",
		);
		expect(listed([vendor({ tenant_scoped: false }), line()])).toBe(`'vendor' ${ALL_WAYS}: price_line`);
	});

	it.each([
		['restrict', { relationships: { vendor: key('vendor', { on_delete: 'restrict' }) } }, {}],
		['the default', { relationships: { vendor: key('vendor') } }, {}],
		['no_action', { relationships: { vendor: key('vendor', { on_delete: 'no_action' }) } }, {}],
		['a key under `fields:`', { relationships: {}, fields: { vendor_id: { type: 'uuid', foreign_key: 'vendors.id' } } }, {}],
		['soft_delete', {}, { behaviors: ['soft_delete'] }],
		['writes: false', {}, NO_WRITES],
		['commands: false', {}, { generate: { commands: false } }],
		['insert_only', {}, { insert_only: true }],
		['its own tenant', {}, TENANT],
	])('passes with %s, and has nothing to warn of', (_what, onLine, onVendor) => {
		expect(issues([vendor(onVendor), line(onLine)])).toEqual([]);
	});

	it('names the ways that are open: `api: false` leaves the commands table, `expose:` what it lists', () => {
		expect(listed([vendor({ api: false }), line()])).toBe("'vendor' (the commands table): price_line");
		const exposed = { entity: { name: 'vendor', plural: 'vendors', expose: ['mcp'] } };
		expect(listed([vendor(exposed), line()])).toBe("'vendor' (MCP, the commands table): price_line");
	});

	it('follows the cascade down: a second shared row, a part, a self-reference, a role, a link that is an entity, a circle', () => {
		const folder = entity('folder', { relationships: { vendor: key('vendor', { on_delete: 'cascade' }), parent: key('folder', { foreign_key: 'parent_id', nullable: true, on_delete: 'cascade' }) }, ...NO_WRITES });
		const site = entity('site', { ...partOf('vendor', 'sites'), ...NO_WRITES });
		const deal = entity('deal', { ...TENANT, roles: { seller: { target: 'vendor', cardinality: 'one', on_delete: 'cascade' } } });
		const link = entity('site_deal', { ...TENANT, relationships: { site: key('site', { on_delete: 'cascade' }), deal: key('deal', { type: 'part_of', inverse: 'sites' }) } });
		const circle = vendor(cascade('folder'));
		expect(listed([circle, folder, site, deal, link, entity('memo', { ...TENANT, ...cascade('folder') })])).toBe(
			`'vendor' ${ALL_WAYS}: deal, memo through folder, site_deal through site`,
		);
	});

	it('names the lower of two shared entities only when it is open itself', () => {
		const region = entity('region');
		const lower = (over: object = {}) => vendor({ ...cascade('region'), ...over });
		expect(listed([region, lower(NO_WRITES), line()])).toBe(`'region' ${ALL_WAYS}: price_line through vendor`);
		expect(listed([region, lower(), line()])).toBe(`'region' ${ALL_WAYS}: price_line through vendor; 'vendor' ${ALL_WAYS}: price_line`);
		expect(refused([region, lower({ behaviors: ['soft_delete'] }), line()])).toContain("'region'");
		expect(listed([entity('region', NO_WRITES), lower(), line()])).toBe(`'vendor' ${ALL_WAYS}: price_line`);
	});

	it('a shared category: a tenant’s expense, straight from it and through a second shared row', () => {
		const expense = entity('expense', { ...TENANT, ...cascade('category') });
		for (const shared of [{}, { tenant_scoped: false }]) {
			expect(listed([entity('category', shared), expense])).toBe(`'category' ${ALL_WAYS}: expense`);
			const under = entity('category', { ...shared, ...cascade('area'), ...NO_WRITES });
			expect(listed([entity('area', shared), under, expense])).toBe(`'area' ${ALL_WAYS}: expense through category`);
		}
	});

	it('a shared kind that nothing deletes itself still goes by its base’s delete, and by its own where the base is closed', () => {
		const family = (onBase: object, onKind: object) => [base('vendor', ['shop'], onBase), entity('shop', { inherits: 'vendor', ...onKind }), entity('shift', { ...TENANT, ...cascade('shop') })];
		expect(listed(family({}, NO_WRITES))).toBe(`'vendor' ${ALL_WAYS}: shift through shop`);
		expect(listed(family(NO_WRITES, {}))).toBe(`'shop' ${ALL_WAYS}: shift`);
		expect(issues(family(NO_WRITES, NO_WRITES))).toEqual([]);
	});

	it('a shared family: its base takes a kind’s, and a kind’s delete takes the base row’s, but no other kind’s', () => {
		const family = (over: object = {}) => [
			base('vendor', ['shop', 'farm'], over),
			entity('shop', { inherits: 'vendor' }),
			entity('farm', { inherits: 'vendor' }),
			line(),
			entity('shift', { ...TENANT, ...cascade('shop') }),
		];
		expect(listed(family())).toBe(`'farm' ${ALL_WAYS}: price_line; 'shop' ${ALL_WAYS}: shift, price_line; 'vendor' ${ALL_WAYS}: price_line, shift through shop`);
		expect(refused(family())).toContain("'soft_delete' to the 'behaviors:' of 'vendor': a deleted");
		expect(refused(family({ behaviors: ['soft_delete'] }))).toBeUndefined();
	});

	it('passes for a tenant’s family child with the cascading key: its repository refuses that delete', () => {
		const item = base('item', ['photo'], TENANT);
		const photo = (over: object = {}) => entity('photo', { inherits: 'item', ...cascade('vendor'), ...over });
		const tag = entity('tag', { ...TENANT, ...cascade('photo') });
		expect(refused([vendor(), item, photo(), tag])).toBeUndefined();
		// The same key on the base: the database takes those rows, and nothing asks whose they are.
		expect(listed([vendor(), base('item', ['photo'], { ...TENANT, ...cascade('vendor') }), photo({ relationships: {} })])).toContain('item, photo through item');
	});

	it('the tenant’s own row and its parts are its own, and a base finds only its own tenant’s kinds; a shared row that takes the tenant itself is refused', () => {
		const household = entity('household');
		const room = entity('room', partOf('household', 'rooms'));
		const member = entity('member', { ...TENANT, ...cascade('household') });
		const shelf = entity('shelf', { ...TENANT, ...cascade('room') });
		expect(issues([household, room, member, shelf], 'household')).toEqual([]);
		expect(issues([household, base('place', ['attic']), entity('attic', { inherits: 'place', ...partOf('household', 'attics') })], 'household')).toEqual([]);
		expect(listed([vendor(), entity('household', cascade('vendor')), member], 'household')).toBe(`'vendor' ${ALL_WAYS}: household, member through household`);
	});

	it('one person’s row takes what its own user pointed at it, and that is theirs to do; not what others point at a shared row under it', () => {
		const card = entity('card', { behaviors: ['user_tracking'] });
		const face = entity('face', partOf('card', 'faces'));
		expect(issues([card, face, entity('order', { ...TENANT, ...cascade('card') }), entity('print', { ...TENANT, ...cascade('face') }), entity('memo', { ...TENANT, ...setNull('card') })])).toEqual([]);
		const folder = entity('folder', { ...cascade('card'), ...NO_WRITES });
		expect(listed([card, folder, entity('order', { ...TENANT, ...cascade('card') }), entity('memo', { ...TENANT, ...cascade('folder') })])).toBe(`'card' ${ALL_WAYS}: memo through folder`);
	});

	it('refuses a person seen through a membership like any other (PEOPLE-1)', () => {
		const person = entity('person', { seen_through: 'resident' });
		const resident = entity('resident', { ...TENANT, ...cascade('person') });
		expect(listed([person, resident])).toBe(`'person' ${ALL_WAYS}: resident`);
	});

	it('says nothing in an app without tenants', () => {
		expect(issues([vendor(), entity('price_line', cascade('vendor')), entity('note', setNull('vendor'))])).toEqual([]);
	});
});

describe('soft_delete from a pattern of the app’s own', () => {
	afterEach(() => _unregisterLibraryPatternForTests('Archived'));

	it('counts', () => {
		registerLibraryPattern(definePattern({ name: 'Archived', columns: [{ name: 'shelf', type: 'text', nullable: true }], impliedBehaviors: ['soft_delete'] } as never));
		expect(issues([vendor({ entity: { name: 'vendor', plural: 'vendors', pattern: 'Archived' } }), line()])).toEqual([]);
	});
});

describe('identity’s `user`, as `subsystem install identity` ships it', () => {
	const shipped = () => readdirSync(IDENTITY).map((file) => parse(readFileSync(path.join(IDENTITY, file), 'utf8')) as RawYaml);
	const setting = entity('user_setting', { ...TENANT, ...cascade('user') });

	it('takes an author’s rows with it (“delete my account”), because no way in deletes a user; one that does is refused', () => {
		expect(issues([...shipped(), setting], 'workspace')).toEqual([]);
		const user = shipped().find((raw) => raw.entity.name === 'user')!;
		expect(writesDisabledBy({ entity: user.entity, generate: user.generate } as never)).toBeNull(); // its service has a delete, for the app's own code
		const opened = shipped().map((raw) => (raw.entity.name === 'user' ? { ...raw, api: true, generate: {} } : raw));
		expect(listed([...opened, setting], 'workspace')).toBe(`'user' ${ALL_WAYS}: user_setting`);
	});

	it.each(['membership', 'workspace'])('says nothing of a tenant’s row that cascades from its `%s`', (target) => {
		expect(issues([...shipped(), entity('badge', { ...TENANT, ...cascade(target) })], 'workspace')).toEqual([]);
	});

	it.each([
		['Nest', ''],
		['pattern-stack', 'target:\n  database: postgres\n  orm: drizzle\n  wiring: pattern-stack\n  http: hono\n'],
	])('generates with them: %s', async (_wiring, target) => {
		const { preflight } = await project([...shipped(), setting], `${target}tenancy:\n  column: workspace_id\n`);
		expect([preflight.runRejections, preflight.invalid]).toEqual([[], []]);
		expect(preflight.validated.map((v) => v.name).sort()).toEqual(['membership', 'user', 'user_setting', 'workspace']);
	}, 60_000);
});

describe('over a project on disk', () => {
	it('`entity new` and `entity validate` refuse it in the same words, once', async () => {
		const { preflight, validate } = await project([vendor({ tenant_scoped: false }), line()]);
		const message = refused([vendor(), line()])!;
		expect(preflight.runRejections.map((r) => r.message)).toEqual([message]);
		expect((await validate('tenant_id')).filter((i) => i.severity === 'error').map((i) => i.message)).toEqual([message]);
	}, 60_000);

	it.each([
		['restrict', vendor(), line({ relationships: { vendor: key('vendor', { on_delete: 'restrict' }) } })],
		['set_null', vendor(), line(setNull('vendor'))],
		['soft_delete', vendor({ behaviors: ['soft_delete'] }), line()],
		['writes: false', vendor(NO_WRITES), line()],
	])('each way out passes every check: %s', async (_way, ...raws) => {
		const { preflight, validate } = await project(raws);
		expect(preflight.runRejections).toEqual([]);
		expect((await validate('tenant_id')).filter((i) => i.severity === 'error')).toEqual([]);
	}, 60_000);

	it('waits while nobody can tell which entity is the tenant', async () => {
		const raws = [entity('household'), entity('member', { ...TENANT, ...cascade('household') }), entity('note', TENANT)];
		raws[1]!.relationships.household.foreign_key = 'home_id';
		const { preflight, validate } = await project(raws, 'tenancy:\n  column: household_id\n');
		expect(preflight.runRejections.map((r) => r.message)).toEqual([expect.stringContaining("Is 'household' the tenant?")]);
		expect((await validate('household_id')).filter((i) => i.severity === 'error').map((i) => i.type)).toEqual(['tenant_entity_unsaid']);
	}, 60_000);
});

describe('a delete that empties every tenant’s reference', () => {
	it('is a warning, for `set_null`, a role’s and a custom field’s value, and through a shared row too', () => {
		const note = entity('note', { ...TENANT, ...setNull('vendor') });
		const folder = entity('folder', { ...cascade('vendor'), ...NO_WRITES });
		const deal = entity('deal', { ...TENANT, roles: { seller: { target: 'folder', cardinality: 'one', nullable: true, on_delete: 'set_null' } } });
		const definition = entity('field_definition', { ...TENANT, behaviors: ['soft_delete'], defines_custom_fields: { options: 'field_option' } });
		const customer = entity('customer', { ...TENANT, custom_fields: { references: ['vendor'] } });
		const raws = [vendor(), note, folder, deal, definition, customer];
		expect(refused(raws)).toBeUndefined();
		expect(warned(raws)).toContain(`'vendor' ${ALL_WAYS}: note.vendor, deal.seller, the custom fields of customer.`);
		// A shared customer's value is nobody's in particular.
		expect(warned([vendor(), definition, { ...customer, tenant_scoped: false }])).toBeUndefined();
		expect(warned([vendor(NO_WRITES), note])).toBeUndefined();
		expect(warned([vendor(), entity('note', setNull('vendor')), line({ relationships: {} })])).toBeUndefined();
	});

	it('stands beside the refusal', () => {
		expect(issues([vendor(), line(), entity('note', { ...TENANT, ...setNull('vendor') })]).map((i) => i.severity)).toEqual(['error', 'warning']);
	});
});

describe('a shared row that a sync deletes too', () => {
	const synced = (over: object = {}) => vendor({ entity: { name: 'vendor', plural: 'vendors', pattern: 'Integrated' }, ...over });
	const ofSync = (raws: RawYaml[]) => validateSyncDeletes(raws.map((raw) => parseRaw(raw)), { definitions: definitionsOf(raws), junctions: [], tenantEntity: null, ...PROJECT }).map((i) => i.type);

	it('is said once: the refusal names the sync and what stops it', () => {
		expect(listed([synced(), line()])).toBe(`'vendor' ${ALL_WAYS}, and a delete at its source: price_line`);
		expect(refused([synced(), line()])).toEndWith("That doesn't stop a sync: for a delete at the source, write 'integration.sink.delete: tombstone' on 'vendor'.");
		expect(ofSync([synced(), line()])).toEqual([]);
	});

	it('is the sync’s warning where no person can', () => {
		expect(issues([synced(NO_WRITES), line()])).toEqual([]);
		expect(ofSync([synced(NO_WRITES), line()])).toEqual(['sync_delete_other_tenants']);
	});

	it('is refused without the sync’s line where the sync only lets go of the row', () => {
		const message = refused([synced({ integration: { sink: { delete: 'tombstone' } } }), line()]);
		expect(message).toContain(`'vendor' ${ALL_WAYS}: price_line.`);
		expect(message).not.toContain('sync');
	});
});
