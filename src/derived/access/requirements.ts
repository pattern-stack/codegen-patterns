/**
 * `requirementsFor` — what each operation asks for: the one place a permission's name comes from (ADR-049 §4, ACCESS-1,
 * ACCESS-2c-2).
 *
 * Its rules read the entity definitions and nothing else, so two readers share it: the permission catalog, over the
 * project's API surface, and one service's render, over its own methods. So the line a service starts with and the row
 * `ACCESS.md` prints can't say different things.
 *
 * **Parts follow their owner.** A part's operation requires its owner's permission, never the part's own: `read` on
 * the owner for a read, `update` on the owner for any write (the row's `onOwner`). A chain resolves upward until an
 * entity that is not a part, or a part that declares the action itself (`permissions: [delete]` on a part gives it
 * its own `delete`). A `read` it declares is its own only on a version or a part that is `insert_only`: any other part is read
 * with its owner's permission (`comesWithOwner`), and the catalog refuses the line.
 *
 * **A kind of a base that is a part follows that owner too**: its row is the base's, so its operations ask what the base's ask.
 * With `access: { grant_children_automatically: false }` on such a base the author tells the kinds apart, so the kind keeps
 * its own permission and its operations ask for both.
 *
 * **A base's operation over a kind's row asks for the kind's permission too, whenever holding the base's doesn't mean holding
 * it** (`kindsAskedFor`): a delete, an update, `findKindById`, … (`ACTIONS[action].onKindRows`). The requirement carries
 * `onRowKind` (the discriminator and the kind's value), so the check reads the row. So `nobody: [image.delete]` holds for a
 * role granted `asset.delete` too, however it was granted.
 *
 * **A link** (a junction) is no entity and has no permission. Each method of its own service asks for one of
 * what the same operation asks through either end's service, so nobody goes round a check by calling it directly.
 *
 * Pure, and in the package's `files`: the templates import it.
 */

import { ACTIONS, actionGatingUseCase, actionsGatingService, actionsReachingKindRows, asksAsItsOwner, type ActionName } from '../../access/actions.js';
import { grantsItsKinds } from '../../schema/access-rules.js';
import { inheritanceChildrenOf, inheritsOf, type InheritanceChild } from '../../schema/inheritance.js';
import { comesWithOwner, partsOf, type OwnedPart } from '../../schema/parts.js';
import { ownsTarget } from '../../schema/relationship-kinds.js';
import { versionTreesOf } from '../../schema/versions.js';
import { VERSION_OPERATIONS } from '../api/versions.js';
import type { ServiceMethod, UseCase } from '../api/types.js';
import { EAV_FIELD_VALUE_ENTITY } from '../wiring/classes.js';
import type { Requirement } from './types.js';

/** What is read of an entity definition: raw YAML and the zod-parsed definition both satisfy it. */
export interface AccessEntityInput {
	entity: { name: string; context?: string };
	relationships?: Readonly<Record<string, { type: string; target: string; foreign_key?: string; inverse?: string }>> | null;
	inherits?: string | { base: string; as?: string };
	discriminator?: string;
	permissions?: readonly (string | { name: string; about?: string })[] | null;
	access?: { grant_children_automatically?: boolean } | null;
	/** Rows are only ever added: a part's then don't come with its owner. */
	insert_only?: boolean;
	/** It has custom fields: their values are another entity's rows, whose service asks for itself. */
	eav?: boolean;
}

export interface DeclaredAction {
	name: string;
	about: string;
	index: number;
}

/** The methods a link puts on its ends' services, by kind (JUNC-0). */
export type LinkMethodKind = Extract<ServiceMethod['kind'], `junction_${string}`>;

/** One way past a link's check: a permission, or several that go together. */
export type LinkAsk = string | [string, string, ...string[]];

export interface Requirements {
	/** What a service method of the entity asks for, in the order it asks. Null: no `ACTIONS` row gates its kind. */
	ofMethod(entity: string, method: Pick<ServiceMethod, 'kind' | 'action'> & { name?: string }): Requirement[] | null;
	ofUseCase(entity: string, kind: UseCase['kind']): Requirement[];
	/** What an operation gated by `action` asks for on every call, on the entity's own rows: more than one, and it needs them all. */
	of(entity: string, action: ActionName): [string, ...string[]];
	/**
	 * What a reader of every row of the entity's table asks for, all of them: a live feed. A base's rows are its kinds' too, so
	 * where holding the base's `read` doesn't mean holding a kind's, that kind's as well.
	 */
	ofEveryRow(entity: string): [string, ...string[]];
	/**
	 * The kinds whose own permission a base's operation also asks for, on a row of theirs. Empty when what the base's own
	 * operation asks covers every kind's, and on an entity that is no base.
	 */
	kindsAsked(base: string, action: ActionName): InheritanceChild[];
	/** An entity's parts whose read asks for something its own doesn't: a version or a log that keeps a `read` of its own. */
	partsReadApart(entity: string): OwnedPart[];
	/**
	 * What a link's own method asks for one of: what the same operation asks on each end's service, each once. `kind` is the
	 * end's method's: `junction_list` for every read of links.
	 */
	ofLink(ends: readonly string[], kind: LinkMethodKind): [LinkAsk, ...LinkAsk[]];
	/**
	 * A part is read with its owner's permission, and a kind of a part with its base's. A `read` of its own then counts for
	 * nothing here, and the catalog refuses it. Only a log's or a version's can be its own.
	 */
	readComesWithOwner(entity: string): boolean;
	/** The entity a part is `part_of`; for a kind that has no permission of its own because its base is a part, the base. */
	ownerOf(entity: string): string | undefined;
	/** The entity's `permissions:`, in the order declared. */
	declaredBy(entity: string): readonly DeclaredAction[];
}

export function permissionName(entity: string, action: string): string {
	return `${entity}.${action}`;
}

/** An input the validators refuse before this runs: a bug if it gets here, so it is thrown, never skipped. */
export function unreachable(message: string): never {
	throw new Error(`[codegen] access catalog: ${message}`);
}

/** A part's edge to its owner, or undefined. P1 (`validate-parts.ts`) holds a part to one owner. */
const ownerEdge = (def: AccessEntityInput) => Object.values(def.relationships ?? {}).find((rel) => ownsTarget(rel));

/** The entity a part is `part_of`, or undefined. */
const partOwner = (def: AccessEntityInput): string | undefined => ownerEdge(def)?.target;

/**
 * The kinds a base's operation over their rows asks about, beside what it asks for itself. A grant on the base ticks a kind's
 * permission only when it names the base, the base passes it on, and both permissions exist. So a kind is asked for when:
 *
 * - the base doesn't pass its grants on;
 * - the base has a context the kind isn't in: a grant on that context reaches the base and not the kind;
 * - the kind is a part: its permission is its owner's, which no grant on the base ticks;
 * - the base is a part: it has no permission to be granted, and its owner's ticks no kind.
 *
 * The flag decides what a grant passes on, never by itself what a service asks. `requirementsFor` then leaves out a kind
 * whose permissions the base's operation asks for anyway.
 */
export function kindsAskedFor(base: AccessEntityInput, definitions: Iterable<AccessEntityInput>): InheritanceChild[] {
	if (typeof base.discriminator !== 'string') return [];
	const defs = new Map([...definitions].map((d) => [d.entity.name, d]));
	const all = !grantsItsKinds(base) || partOwner(base) !== undefined;
	return inheritanceChildrenOf(base.entity.name, defs.values()).filter((kind) => {
		const def = defs.get(kind.name)!;
		return all || (base.entity.context !== undefined && def.entity.context !== base.entity.context) || partOwner(def) !== undefined;
	});
}

/** `definitions` is the whole set: a part's owner and a base's kinds are in it. */
export function requirementsFor(definitions: Iterable<AccessEntityInput>): Requirements {
	const defs = new Map<string, AccessEntityInput>();
	for (const d of definitions) defs.set(d.entity.name, d);
	const definitionOf = (entity: string): AccessEntityInput => defs.get(entity) ?? unreachable(`'${entity}' has no definition`);

	const declaredBy = (entity: string): DeclaredAction[] =>
		(definitionOf(entity).permissions ?? []).map((entry, index) =>
			typeof entry === 'string' ? { name: entry, about: '', index } : { name: entry.name, about: entry.about ?? '', index },
		);
	/** The base of a kind, when it is a part: the kind's row is that part's row. */
	const partBaseOf = (entity: string): AccessEntityInput | undefined => {
		const base = inheritsOf(definitionOf(entity))?.base;
		const def = base === undefined ? undefined : defs.get(base);
		return def !== undefined && partOwner(def) !== undefined ? def : undefined;
	};
	const readComesWithOwner = (entity: string): boolean => {
		const def = definitionOf(entity);
		const edge = ownerEdge(def);
		const base = partBaseOf(entity);
		return (edge !== undefined && comesWithOwner(edge, def)) || (base !== undefined && readComesWithOwner(base.entity.name));
	};
	/** Whether a part keeps `action` for itself. */
	const declares = (entity: string, action: string) => declaredBy(entity).some((d) => d.name === action) && !(action === 'read' && readComesWithOwner(entity));
	/** A kind of a part whose author tells the kinds apart: it has its own permission, and asks for the owner's as well. */
	const keepsItsOwn = (entity: string): boolean => {
		const base = partBaseOf(entity);
		return base !== undefined && !grantsItsKinds(base) && partOwner(definitionOf(entity)) === undefined;
	};
	const ownerOf = (entity: string): string | undefined => {
		const own = partOwner(definitionOf(entity));
		return own ?? (keepsItsOwn(entity) ? undefined : partBaseOf(entity)?.entity.name);
	};

	/**
	 * What an operation gated by `action` on `entity` checks: the entity's own permission, or, for a part that has not
	 * declared the action itself, its owner's (`onOwner`), walking up the chain. More than one for a kind of a part that has
	 * an owner or a permission beside its base's.
	 */
	const resolve = (entity: string, action: ActionName, below: readonly string[] = []): Requirement[] => {
		if (below.includes(entity)) unreachable(`the parts ${[...below, entity].join(' → ')} own each other in a cycle`);
		const own: Requirement = { permission: permissionName(entity, action) };
		const [owner, base, keeps] = [partOwner(definitionOf(entity)), partBaseOf(entity), keepsItsOwn(entity)];
		if ((owner === undefined && base === undefined) || (!keeps && declares(entity, action))) return [own];
		const up = (to: string, needs: ActionName) => {
			// P2 refuses a part whose owner has no YAML, P3 an ownership cycle (`validate-parts.ts`).
			if (!defs.has(to)) unreachable(`${entity} is a part of '${to}', which has no definition`);
			return resolve(to, needs, [...below, entity]).map((r) => ({ permission: r.permission, through: [entity, ...(r.through ?? [to])] }));
		};
		return distinct([
			...(owner === undefined ? [] : up(owner, ACTIONS[action].onOwner)),
			// The same row, so the same action.
			...(base === undefined ? [] : up(base.entity.name, action)),
			...(keeps ? [own] : []),
		]);
	};

	const requires = (entity: string, actions: readonly ActionName[], reachingKindRows: readonly ActionName[]): Requirement[] => {
		// An upsert on a part checks its owner's `update` under both of its actions: one entry.
		const out = distinct(actions.flatMap((action) => resolve(entity, action)));
		const always = new Set(out.map((r) => r.permission));
		const discriminator = definitionOf(entity).discriminator!;
		for (const action of reachingKindRows) {
			for (const kind of kindsAskedFor(definitionOf(entity), defs.values())) {
				for (const r of resolve(kind.name, action)) {
					if (always.has(r.permission)) continue;
					out.push({
						...r,
						onRowKind: { discriminator, value: kind.as, entity: kind.name, label: `${r.permission} on a row whose ${discriminator} is ${kind.as}` },
					});
				}
			}
		}
		return out;
	};

	/**
	 * What copying a version into a new draft adds: what `create` asks of each entity whose rows it copies, the version itself, its
	 * parts, theirs, and the kinds of any of them. Which those are is the version's tree, which the copy walks (`copyVersion`).
	 */
	const copiedRows = (version: string): Requirement[] =>
		versionTreesOf(defs.values())
			.filter((tree) => tree.version === version)
			.flatMap(({ parts }) => [version, ...parts.map((part) => part.entity)].flatMap((entity) => resolve(entity, 'create').map(({ permission }) => ({ permission, copies: entity }))));

	/**
	 * What a part's method that is part of an operation on its owner asks (`asOwner`): what that action asks on the owner,
	 * and the part's own permission too when it keeps one.
	 */
	const asOwners = (entity: string, action: ActionName): Requirement[] => {
		const owner = ownerOf(entity) ?? unreachable(`'${entity}' is saved with its owner, and has none`);
		return distinct([
			...resolve(owner, action, [entity]).map((r) => ({ permission: r.permission, through: [entity, ...(r.through ?? [owner])] })),
			...(declares(entity, action) ? [{ permission: permissionName(entity, action) }] : []),
		]);
	};

	const ofMethod: Requirements['ofMethod'] = (entity, method) => {
		const actions = actionsGatingService(method);
		if (actions.length === 0) return null;
		if (actions.some((action) => asksAsItsOwner(action, method.kind))) return distinct(actions.flatMap((action) => asOwners(entity, action)));
		const copies = method.kind === 'version_operation' && VERSION_OPERATIONS.some((o) => o.name === method.name && o.copiesParts);
		return distinct([
			...requires(entity, actions, actionsReachingKindRows({ layer: 'service', kind: method.kind })),
			...(copies ? copiedRows(entity) : []),
			...(method.kind === 'eav_read' ? ofFields(entity, false) : []),
		]);
	};
	/** What `FieldValueService` asks for when an operation reads or saves an entity's custom fields through it. */
	const ofFields = (entity: string, writes: boolean): Requirement[] => {
		if (definitionOf(entity).eav !== true || !defs.has(EAV_FIELD_VALUE_ENTITY)) return [];
		return requires(EAV_FIELD_VALUE_ENTITY, writes ? ['create', 'update'] : ['read'], []).map((r) => ({
			...r,
			askedBy: { entity: EAV_FIELD_VALUE_ENTITY, ...(writes ? { when: 'custom fields are sent' } : {}) },
		}));
	};
	const permissionsOf = (entity: string, action: ActionName) => resolve(entity, action).map((r) => r.permission) as [string, ...string[]];

	return {
		ofMethod,
		ofUseCase: (entity, kind) => {
			const action = actionGatingUseCase(kind);
			const fields = kind === 'find_by_id_with_fields' || kind === 'list_with_fields' || kind === 'create' || kind === 'update';
			return distinct([...requires(entity, [action], actionsReachingKindRows({ layer: 'use_case', kind })), ...(fields ? ofFields(entity, action !== 'read') : [])]);
		},
		of: permissionsOf,
		ofEveryRow: (entity) => [...new Set(requires(entity, ['read'], ['read']).map((r) => r.permission))] as [string, ...string[]],
		kindsAsked: (base, action) => {
			const always = new Set(permissionsOf(base, action));
			return kindsAskedFor(definitionOf(base), defs.values()).filter((kind) => permissionsOf(kind.name, action).some((p) => !always.has(p)));
		},
		partsReadApart: (entity) => {
			const asked = new Set(permissionsOf(entity, 'read'));
			return partsOf(entity, defs.values()).filter((part) => permissionsOf(part.name, 'read').some((p) => !asked.has(p)));
		},
		ofLink: (ends, kind) => {
			const asks = new Map(
				ends.map((end) => {
					const all = ofMethod(end, { kind })!.map((r) => r.permission);
					return [all.join('\n'), (all.length === 1 ? all[0]! : all) as LinkAsk] as const;
				}),
			);
			const [first, ...rest] = asks.values();
			return first === undefined ? unreachable('a link joins no entity') : [first, ...rest];
		},
		readComesWithOwner,
		ownerOf,
		declaredBy,
	};
}

/** Whether an update or a delete of this entity also asks for the permission of the row's kind, so its repository has to say which that is. */
export function asksRowKind(entity: AccessEntityInput, definitions: Iterable<AccessEntityInput>): boolean {
	if (typeof entity.discriminator !== 'string') return false;
	const { kindsAsked } = requirementsFor(definitions);
	return (['update', 'delete'] as const).some((action) => kindsAsked(entity.entity.name, action).length > 0);
}

/** Each once: the same permission, on the same rows. */
function distinct(requires: readonly Requirement[]): Requirement[] {
	const key = (r: Requirement) => `${r.permission}\n${r.onRowKind?.value ?? ''}`;
	return requires.filter((r, i) => requires.findIndex((q) => key(q) === key(r)) === i);
}
