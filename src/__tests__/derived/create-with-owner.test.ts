/**
 * PART-4: which parts an owner's create takes, each yes and no with the line of the YAML behind it, what a part saved
 * that way asks, and the method it gets for it.
 */
import { describe, expect, it } from 'bun:test';

import { inOwnersCreate, partsInCreate } from '../../derived/api/parts-in-create';
import { requirementsFor } from '../../derived/access';
import { evaluate } from './_evaluate';
import type { DefinitionSet } from './_inputs';
import { deriveSet } from './_inputs';
import { renderAllBackendFiles, renderEntities } from './_render';
import { accessOf, type Doc } from './access/_access';

const NAME = { name: { type: 'string', required: true } };

const plain = (name: string, extra: Doc = {}, block: Doc = {}): Doc => ({ entity: { name, plural: `${name}s`, ...block }, fields: NAME, ...extra });

const part = (name: string, owner: string, extra: Doc = {}, type = 'part_of'): Doc =>
	plain(name, { relationships: { owner: { type, target: owner, foreign_key: `${owner}_id`, inverse: `${name}s` } }, ...extra });

const setOf = (...docs: Doc[]) => ({ definitions: docs as unknown as DefinitionSet['entities'], tenancyColumn: 'tenant_id' });

/** Where the list says no, as `<entity> <path>`; `taken` when it says yes. */
function answer(owner: Doc, line: Doc, way: 'rest' | 'mcp' = 'rest'): string {
	const { taken, at } = inOwnersCreate((line.entity as { name: string }).name, setOf(owner, line))!.ways[way];
	return taken ? `taken ${at.path.join('.')}` : `${(at.doc as { name: string }).name} ${at.path.join('.')}`;
}

const purchase = plain('purchase');

describe("the parts an owner's create takes", () => {
	const CASES: [string, Doc, Doc, string][] = [
		['a part', purchase, part('line', 'purchase'), 'taken relationships.owner'],
		['a version', purchase, part('line', 'purchase', {}, 'version_of'), 'line relationships.owner.type'],
		['rows only ever added', purchase, part('line', 'purchase', { insert_only: true }), 'line insert_only'],
		['a part with writes off', purchase, part('line', 'purchase', { generate: { writes: false } }), 'line generate.writes'],
		['an owner with writes off', plain('purchase', { generate: { writes: false } }), part('line', 'purchase'), 'purchase generate.writes'],
		['an owner with the old custom fields', plain('purchase', { eav: true }), part('line', 'purchase'), 'purchase eav'],
		['a part with the old custom fields', purchase, part('line', 'purchase', { eav: true }), 'line eav'],
		['a part off the network', purchase, part('line', 'purchase', { api: false }), 'line api'],
		['an owner off the network', plain('purchase', { api: false }), part('line', 'purchase'), 'purchase api'],
	];
	for (const [title, owner, line, expected] of CASES) {
		it(title, () => expect(answer(owner, line)).toBe(expected));
	}

	it('each way in answers for itself', () => {
		const owner = plain('purchase', {}, { expose: ['rest'] });
		expect(answer(owner, part('line', 'purchase'))).toBe('taken relationships.owner');
		expect(answer(owner, part('line', 'purchase'), 'mcp')).toBe('purchase entity.expose');
	});

	it('a base whose every kind has a table has no create, so takes none', () => {
		const base = plain('purchase', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['order'], required: true } } });
		const kind = { entity: { name: 'order', plural: 'orders' }, inherits: 'purchase', fields: {} } as Doc;
		const set = setOf(base, kind, part('line', 'purchase'));
		expect(inOwnersCreate('line', set)!.ways.rest).toMatchObject({ taken: false, at: { doc: { name: 'purchase' }, path: ['discriminator'] } });
	});

	it("a kind's create doesn't take its base's parts, and the list says so", () => {
		const base = plain('purchase', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['order', 'plain'], required: true } } });
		const kind = { entity: { name: 'order', plural: 'orders' }, inherits: 'purchase', fields: {} } as Doc;
		const set = setOf(base, kind, part('line', 'purchase'), part('note', 'order'));
		const listed = partsInCreate('order', set);
		expect(listed.map((p) => [p.part, p.inBody])).toEqual([['note', true], ['line', false]]);
		expect(listed[1]!.ways.rest.at).toEqual({ doc: { kind: 'entity', name: 'order' }, path: ['inherits'] });
		expect(partsInCreate('purchase', set).map((p) => [p.part, p.inBody])).toEqual([['line', true]]);
	});

	it('a part takes the user of its owner only when both have one', () => {
		const owned = plain('purchase', { behaviors: ['user_tracking'] });
		const both = setOf(owned, part('line', 'purchase', { behaviors: ['user_tracking'] }));
		expect(inOwnersCreate('line', both)!.userProperty).toBe('userId');
		expect(inOwnersCreate('line', setOf(purchase, part('line', 'purchase', { behaviors: ['user_tracking'] })))!.userProperty).toBeNull();
		expect(inOwnersCreate('line', setOf(owned, part('line', 'purchase')))!.userProperty).toBeNull();
	});
});

describe('what saving a part with its owner asks', () => {
	const asks = (line: Doc, method: string, kind: 'create' | 'create_with_owner' | 'create_with_owner_ask') => {
		const requirements = requirementsFor([purchase, line] as never);
		return requirements.ofMethod('line', { name: method, kind } as never)!.map((r) => r.permission);
	};

	it('what creating the owner asks, not its update', () => {
		const line = part('line', 'purchase');
		expect(asks(line, 'create', 'create')).toEqual(['purchase.update']);
		expect(asks(line, 'createWithOwner', 'create_with_owner')).toEqual(['purchase.create']);
		expect(asks(line, 'requireCreateWithOwner', 'create_with_owner_ask')).toEqual(['purchase.create']);
	});

	it("and the part's own create, when it declares one", () => {
		const line = part('line', 'purchase', { permissions: ['create'] });
		expect(asks(line, 'createWithOwner', 'create_with_owner').sort()).toEqual(['line.create', 'purchase.create']);
	});

	it('of a part whose owner is a part, what adding that owner asks', () => {
		const note = part('note', 'line');
		const requirements = requirementsFor([purchase, part('line', 'purchase'), note] as never);
		expect(requirements.ofMethod('note', { name: 'createWithOwner', kind: 'create_with_owner' } as never)!.map((r) => r.permission)).toEqual(['purchase.update']);
	});

	it('the catalog lists the method under it', () => {
		const access = accessOf([purchase, part('line', 'purchase')]);
		expect(JSON.stringify(access)).toContain('createWithOwner');
	});
});

describe("the part's service", () => {
	const service = (line: Doc) => {
		const set = { entities: [purchase, line], junctions: [] } as unknown as DefinitionSet;
		const methods = deriveSet(set).get('line')!.service.methods.map((m) => m.name);
		const [, text] = [...renderEntities(set, ['line'])].find(([file]) => file.endsWith('line.service.ts'))!;
		return { methods, text };
	};

	it('has createWithOwner, with its transaction required, when a way in takes it', () => {
		const { methods, text } = service(part('line', 'purchase'));
		expect(methods).toContain('createWithOwner');
		expect(methods).toContain('requireCreateWithOwner');
		expect(text).toContain('async createWithOwner(');
		expect(text).toContain('tx: DrizzleTx,');
		expect(text).toContain("this.ownerMadeHere(owner, 'purchase', tx)");
	});

	it('has neither when no way in does', () => {
		const { methods, text } = service(part('line', 'purchase', { api: false }));
		expect(methods.filter((m) => /CreateWithOwner|createWithOwner/.test(m))).toEqual([]);
		expect(text).not.toContain('createWithOwner');
	});
});

describe("a part the owner's create doesn't take is refused by name in its body", () => {
	async function refusedIn(line: Doc, body: object, more: Doc[] = []): Promise<unknown> {
		const docs = [purchase, line, ...more];
		const names = docs.map((d) => (d.entity as { name: string }).name);
		const files = renderAllBackendFiles({ entities: docs, junctions: [] } as unknown as DefinitionSet, names);
		const schema = (await evaluate(files, 'src/modules/purchases/dto/create-purchase.dto.ts'))['CreatePurchaseSchema'] as { safeParse(v: unknown): { error?: { issues: { code: string; path: PropertyKey[]; keys?: string[] }[] } } };
		return schema.safeParse(body).error?.issues.map((i) => [i.code, i.path.join('.'), i.keys]);
	}
	const unknown = (path: string, key: string) => [['unrecognized_keys', path, [key]]];
	const CASES: [string, Doc][] = [
		['off the network (`api: false`)', part('line', 'purchase', { api: false })],
		['of rows only ever added', part('line', 'purchase', { insert_only: true })],
		['with writes off', part('line', 'purchase', { generate: { writes: false } })],
		['a version', part('line', 'purchase', {}, 'version_of')],
	];
	for (const [title, line] of CASES) {
		it(title, async () => expect(await refusedIn(line, { name: 'p', lines: [] })).toEqual(unknown('', 'lines')));
	}

	it("a line's own parts", async () => {
		const body = { name: 'p', lines: [{ name: 'l', notes: [] }] };
		expect(await refusedIn(part('line', 'purchase'), body, [part('note', 'line')])).toEqual(unknown('lines.0', 'notes'));
	});
});
