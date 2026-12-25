/**
 * Which writes a service has (LAYER-3b): the derivation and the rendered class, against a list written by hand. With
 * `generate: { writes: false }` a service has none, and its repository keeps every one.
 */
import { describe, expect, it } from 'bun:test';

import type { DefinitionSet } from './_inputs';
import { baselineSet, deriveSet } from './_inputs';
import { VERSION_OPERATIONS } from '../../derived/api/versions';
import { parseClasses } from './_generated-files';
import { renderEntities } from './_render';
import { RENDER_MATRIX } from './_render-matrix';
import { registerLibraryPattern } from '../../patterns/registry';

type Definition = DefinitionSet['entities'][number];

const matrix = (id: string, name: string) => RENDER_MATRIX.find((c) => c.id === id)!.entities.find((d) => d.entity.name === name)!;
const off = (d: Definition): Definition => ({ ...d, generate: { writes: false } }) as Definition;
const keyed = (d: Definition, field: string): Definition => ({ ...d, unique_indexes: [{ fields: [field], natural_key: true }] }) as unknown as Definition;

const onlyAdded = (d: Definition): Definition => ({ ...d, insert_only: true }) as Definition;

const contact = matrix('matrix-role', 'contact');
const account = matrix('matrix-api-false', 'account');
const parcel = matrix('matrix-family-no-natural-key', 'parcel');
const crate = matrix('matrix-family-no-natural-key', 'crate');
const shipment = matrix('matrix-family-every-kind-has-child', 'shipment');
const freights = [matrix('matrix-family-every-kind-has-child', 'air_freight'), matrix('matrix-family-every-kind-has-child', 'sea_freight')];
const keyedAccount = keyed(account, 'name');
const keyedParcel = keyed(parcel, 'weight');

/** A link is an entity (PART-3): two `belongs_to`, and the pair as its natural key. */
const link = {
	entity: { name: 'contact_account', plural: 'contact_accounts' },
	fields: {},
	relationships: { contact: { type: 'belongs_to', target: 'contact', foreign_key: 'contact_id' }, account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
	unique_indexes: [{ fields: ['contact_id', 'account_id'], natural_key: true }],
} as unknown as Definition;

const THREE = ['create', 'update', 'delete'];
const UPSERT = 'upsertByNaturalKey';
const WRITES = [...THREE, UPSERT];

const CASES: { title: string; set: Definition[]; entity: string; has: string[] }[] = [
	{ title: 'a plain entity', set: [contact], entity: 'contact', has: THREE },
	{ title: 'a plain entity, writes off', set: [off(contact)], entity: 'contact', has: [] },
	{ title: 'a natural key', set: [keyedAccount], entity: 'account', has: WRITES },
	{ title: 'a natural key, writes off', set: [off(keyedAccount)], entity: 'account', has: [] },
	{ title: 'a link', set: [contact, account, link], entity: 'contact_account', has: WRITES },
	{ title: 'a link, writes off', set: [contact, account, off(link)], entity: 'contact_account', has: [] },
	{ title: 'rows that are only ever added', set: [onlyAdded(contact)], entity: 'contact', has: ['create'] },
	{ title: 'the same with a natural key', set: [onlyAdded(keyedAccount)], entity: 'account', has: ['create', UPSERT] },
	{ title: 'the same, writes off', set: [off(onlyAdded(keyedAccount))], entity: 'account', has: [] },
	{ title: 'a kind', set: [parcel, crate], entity: 'crate', has: THREE },
	{ title: 'a kind of a base with a natural key', set: [keyedParcel, crate], entity: 'crate', has: WRITES },
	{ title: 'a kind with writes off, under a writable base', set: [keyedParcel, off(crate)], entity: 'crate', has: [] },
	{ title: 'the writable base of that kind', set: [keyedParcel, off(crate)], entity: 'parcel', has: WRITES },
	{ title: 'a kind under a base with writes off', set: [off(keyedParcel), crate], entity: 'crate', has: WRITES },
	{ title: 'the base with writes off of that kind', set: [off(keyedParcel), crate], entity: 'parcel', has: [] },
	{ title: 'a base whose every kind has a child', set: [shipment, ...freights], entity: 'shipment', has: ['update', 'delete'] },
	{ title: 'the same base with a natural key', set: [keyed(shipment, 'weight'), ...freights], entity: 'shipment', has: ['update', 'delete'] },
];

/** The generated class of `layer`, read from its source. */
function rendered(set: DefinitionSet, entity: string, layer: 'service' | 'repository') {
	const [, text] = [...renderEntities(set, [entity])].find(([file]) => file.endsWith(`.${layer}.ts`))!;
	return { text, methods: parseClasses(text).find((c) => new RegExp(`${layer}$`, 'i').test(c.name))!.methods };
}

describe('the writes a service has', () => {
	for (const { title, set, entity, has } of CASES) {
		it(`${title}: ${has.join(', ') || 'none'}`, () => {
			const definitions = { entities: set, junctions: [] };
			const surface = deriveSet(definitions).get(entity)!;
			expect(surface.service.methods.filter((m) => WRITES.includes(m.name)).map((m) => m.name)).toEqual(has);
			expect(rendered(definitions, entity, 'service').methods.filter((m) => WRITES.includes(m))).toEqual(has);
		});
	}

	it('the repository keeps every write, writes on or off', () => {
		for (const [on, entity] of [[keyedAccount, 'account'], [crate, 'crate']] as const) {
			const others = entity === 'crate' ? [keyedParcel] : [];
			const names = (d: Definition) => deriveSet({ entities: [...others, d], junctions: [] }).get(entity)!.repository.methods.map((m) => m.name);
			expect(names(on)).toEqual(expect.arrayContaining(WRITES));
			expect(names(off(on))).toEqual(names(on));
			// `insert_only` can't be a family's; its repository still has `update` and `delete`, to refuse them by name.
			if (entity === 'account') expect(names(onlyAdded(on))).toEqual(names(on));
		}
	});

	it('`create` takes what a create request must have: the create DTO, a kind’s flat one', () => {
		const text = (set: Definition[], entity: string) => rendered({ entities: set, junctions: [] }, entity, 'service').text;
		expect(text([contact], 'contact')).toContain('create(input: CreateContactDto & globalThis.Partial<Contact>, tx?: DrizzleTx): Promise<Contact> {');
		expect(text([parcel, crate], 'crate')).toContain('create(input: CreateCrateDto & CrateCreate, tx?: DrizzleTx): Promise<CrateFlat> {');
	});
});

describe('the operations on a version (`version_of`)', () => {
	const names = VERSION_OPERATIONS.map((o) => o.name);
	const set = baselineSet();
	const withVersion = (change: (d: Definition) => Definition) => ({
		...set,
		entities: set.entities.map((d) => (d.entity.name === 'price_list_version' ? change(d) : d)),
	});

	it('are on its service with writes on, and off it with writes off', () => {
		const has = (s: DefinitionSet) => rendered(s, 'price_list_version', 'service').methods.filter((m) => names.includes(m));
		expect(has(set)).toEqual(names);
		expect(has(withVersion(off))).toEqual([]);
	});

	it('the names are held against an app’s base either way, and only on a version', () => {
		const claims = (s: DefinitionSet, entity: string) => /this\.claimVersionOperations\(\w+, \[(.*)\]\);/.exec(rendered(s, entity, 'service').text)?.[1];
		const held = names.map((name) => `'${name}'`).join(', ');
		expect(claims(set, 'price_list_version')).toBe(held);
		expect(claims(withVersion(off), 'price_list_version')).toBe(held);
		expect(claims(set, 'price_list')).toBeUndefined();
	});

	it('a pattern that lists one is refused when generating, on a version', () => {
		registerLibraryPattern({
			name: 'SwPublishing',
			extends: ['Base'],
			repositoryClass: 'BaseRepository',
			serviceClass: 'SwPublishingService',
			repositoryImport: '@shared/base-classes/base-repository',
			serviceImport: '@shared/custom/sw-publishing-service',
			serviceInheritedMethods: ['count, publish'],
		});
		const publishing = (d: Definition) => ({ ...d, entity: { ...d.entity, pattern: 'SwPublishing' } }) as Definition;
		expect(() => rendered(withVersion(publishing), 'price_list_version', 'service')).toThrow(
			/Method 'publish' is contributed by the spine 'SwPublishing' \(service\) and the generated service's operations on a version/,
		);
		expect(rendered({ entities: [publishing(contact)], junctions: [] }, 'contact', 'service').text).toContain('extends WithAnalytics(\n  SwPublishingService<');
	});
});

describe('the create path a base names for a kind (`KindRequiresChildError`)', () => {
	it("is the kind's service, or its repository when the kind's writes are off, for a create and for an upsert", () => {
		const path = (child: Definition) => rendered({ entities: [keyedParcel, child], junctions: [] }, 'parcel', 'repository').text;
		for (const method of ['create', 'upsertByNaturalKey']) {
			expect(path(crate)).toContain(`'CrateService.${method}'`);
			expect(path(off(crate))).toContain(`'CrateRepository.${method}'`);
		}
		expect(path(off(crate))).not.toContain('CrateService');
	});
});
