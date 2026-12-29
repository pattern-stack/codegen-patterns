/**
 * FAM-2 — the parser's steps from one scope to another (`scope-steps.ts`) are the ones the derivation takes (`scopeWalk`),
 * over EVERY model of two families and one plain entity: whoever each of the five is part of. P3 refuses exactly the models
 * the derivation can't finish, and a lone render reaches every entity whose scope an edit changes.
 */
import { describe, expect, it } from 'bun:test';

import { scopeOfEntity } from '../../emitters/relations/scope';
import { scopeFollowers } from '../../parser/scope-steps';
import { validateParts } from '../../parser/validate-parts';
import { EntityDefinitionSchema, type EntityDefinition } from '../../schema/entity-definition.schema';
import { parseRaw, type RawYaml } from './inheritance-family';

// `a` is a base with the child `a1`, `b` one with the child `b1`; `c` is plain.
const FAMILY: Record<string, RawYaml> = {
	a: { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['a1', 'other'], required: true } } },
	a1: { inherits: 'a' },
	b: { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['b1', 'other'], required: true } } },
	b1: { inherits: 'b' },
	c: {},
};
const NAMES = Object.keys(FAMILY);

const raw = (name: string, owner: string | null, more: RawYaml = {}): RawYaml => ({
	entity: { name, plural: `${name}s` },
	fields: {},
	...FAMILY[name],
	...(owner === null ? {} : { relationships: { owner: { type: 'part_of', target: owner, foreign_key: 'owner_id', inverse: `${name}_parts` } } }),
	...more,
});

/** Each entity parsed once per owner it can have: 5 × 5 shapes, combined into the 5⁵ models below. */
const SHAPES = Object.fromEntries(
	NAMES.map((name) => [
		name,
		[null, ...NAMES.filter((o) => o !== name)].map((owner) => ({
			parsed: parseRaw(raw(name, owner)),
			def: EntityDefinitionSchema.parse(raw(name, owner)),
			// A child declares no lifecycle of its own (R5).
			deletable: EntityDefinitionSchema.parse(raw(name, owner, FAMILY[name]!.inherits ? {} : { behaviors: ['soft_delete'] })),
		})),
	]),
);
type Shape = (typeof SHAPES)[string][number];

function* models(names = NAMES): Generator<Record<string, Shape>> {
	const [name, ...rest] = names;
	if (name === undefined) return yield {};
	for (const tail of models(rest)) for (const shape of SHAPES[name]!) yield { ...tail, [name]: shape };
}

/** Every entity's scope as JSON, or `null` when the derivation refuses the model. */
function scopes(defs: Record<string, EntityDefinition>): Record<string, string> | null {
	const input = {
		definitions: () => Object.values(defs),
		definitionOf: (n: string) => defs[n],
		pluralOf: (n: string) => `${n}s`,
		tenancyColumn: 'tenant_id',
		tablePrefix: '',
	};
	try {
		return Object.fromEntries(NAMES.map((n) => [n, JSON.stringify(scopeOfEntity(n, input))]));
	} catch (err) {
		if (!/closes a cycle/.test(String(err))) throw err;
		return null;
	}
}

const defsOf = (model: Record<string, Shape>, deletable?: string) =>
	Object.fromEntries(NAMES.map((n) => [n, n === deletable ? model[n]!.deletable : model[n]!.def]));

describe('the parser and the scope derivation take the same steps', () => {
	it('P3 refuses a model exactly when its scopes cannot be derived; a lone render reaches every scope an edit changes', () => {
		const wrong: string[] = [];
		let loops = 0;
		let changes = 0;
		for (const model of models()) {
			const parsed = NAMES.map((n) => model[n]!.parsed);
			const say = () => NAMES.map((n) => `${n}<-${Object.values(model[n]!.def.relationships ?? {})[0]?.target ?? '-'}`).join(' ');
			const refused = validateParts(parsed, { tenancyColumn: 'tenant_id', tenantEntity: null, definitions: NAMES.map((n) => model[n]!.def) }).some((i) => i.type === 'part_of_cycle');
			const before = scopes(defsOf(model));
			if (refused !== (before === null)) wrong.push(`${say()}: P3 ${refused ? 'refuses' : 'accepts'} it`);
			if (before === null) {
				loops++;
				continue;
			}
			const followersOf = scopeFollowers(parsed);
			for (const edited of NAMES) {
				const after = scopes(defsOf(model, edited))!;
				const reached = followersOf(edited);
				for (const n of NAMES) {
					if (n === edited || before[n] === after[n]) continue;
					changes++;
					if (!reached.includes(n)) wrong.push(`${say()}: soft_delete on ${edited} changes ${n}'s scope, not reached`);
				}
			}
		}
		expect(wrong.slice(0, 5)).toEqual([]);
		// Both halves are about something.
		expect(loops).toBeGreaterThan(1000);
		expect(changes).toBeGreaterThan(1000);
	});
});

describe('a person, their membership and what is part of either (PEOPLE-1)', () => {
	// `u` is seen through `m`; `h` is the tenant. Each of `m`, `h` and `p` can be a part of another, and so of the person too.
	const PEOPLE = ['u', 'm', 'h', 'p'];
	const key = (target: string, foreign_key: string) => ({ type: 'belongs_to', target, foreign_key });
	const person = (name: string, owner: string | null, more: RawYaml = {}): RawYaml => {
		const own: RawYaml = name === 'u' ? { seen_through: 'm' } : name === 'm' ? { tenant_scoped: true } : {};
		const relationships = {
			...(name === 'm' && owner !== 'u' ? { person: key('u', 'u_id') } : {}),
			...(name === 'm' && owner !== 'h' ? { tenant: key('h', 'tenant_id') } : {}),
			...(owner === null ? {} : { owner: { type: 'part_of', target: owner, foreign_key: owner === 'h' && name === 'm' ? 'tenant_id' : `${owner}_id`, inverse: `${name}_parts` } }),
		};
		return { entity: { name, plural: `${name}s` }, fields: {}, ...own, relationships, ...more };
	};
	const scopesOf = (docs: Record<string, RawYaml>) => {
		const defs = new Map(Object.entries(docs).map(([n, d]) => [n, EntityDefinitionSchema.parse(d)]));
		const input = { definitions: () => defs.values(), definitionOf: (n: string) => defs.get(n), pluralOf: (n: string) => `${n}s`, tenancyColumn: 'tenant_id', tablePrefix: '' };
		return Object.fromEntries(PEOPLE.map((n) => [n, JSON.stringify(scopeOfEntity(n, input))]));
	};

	it('a lone render reaches every scope an edit changes, over every such model that has scopes', () => {
		const wrong: string[] = [];
		const changed = new Set<string>();
		let loops = 0;
		for (const m of [null, 'h', 'p', 'u']) {
			for (const h of [null, 'p', 'u']) {
				for (const p of [null, 'm', 'h', 'u']) {
					const owners: Record<string, string | null> = { u: null, m, h, p };
					const docs = (edited?: string) => Object.fromEntries(PEOPLE.map((n) => [n, person(n, owners[n]!, n === edited ? { behaviors: ['soft_delete'] } : {})]));
					let before: Record<string, string>;
					try {
						before = scopesOf(docs());
					} catch (err) {
						if (!/closes a cycle/.test(String(err))) throw err;
						loops++;
						continue;
					}
					const followersOf = scopeFollowers(PEOPLE.map((n) => parseRaw(person(n, owners[n]!))));
					for (const edited of PEOPLE) {
						const after = scopesOf(docs(edited));
						for (const n of PEOPLE) {
							if (n === edited || before[n] === after[n]) continue;
							changed.add(`${edited} ${n}`);
							if (!followersOf(edited).includes(n)) wrong.push(`m<-${m} h<-${h} p<-${p}: soft_delete on ${edited} changes ${n}'s scope, not reached`);
						}
					}
				}
			}
		}
		expect(wrong).toEqual([]);
		expect(loops).toBeGreaterThan(5);
		// The person by their membership, what is a part of them by both, and them by what their membership is a part of.
		for (const pair of ['m u', 'u p', 'm p', 'p u']) expect(changed).toContain(pair);
	});
});
