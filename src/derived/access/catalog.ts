/**
 * `derivePermissionCatalog` — every permission the project has, derived once from the API surface (ADR-049 §4,
 * ADR-046, ACCESS-1).
 *
 * A permission `<entity>.<action>` exists for one of two reasons, and carries which:
 *
 * 1. A generated operation needs it. Every use case and every emitted service method the surface lists is looked up
 *    in `ACTIONS` by kind; the actions that gate it are what it requires. So an entity with `generate: { writes:
 *    false }` has no write permissions unless a generated write on it still exists (a writable part's, a junction's
 *    fan-out, a natural-key upsert): it has no write use cases, and nothing is hand-listed.
 * 2. The entity's YAML declares it (`permissions: [reassign]`), for a hand-written method.
 *
 * **Parts follow their owner.** A part's operation requires its owner's permission, never the part's own: `read` on
 * the owner for a read, `update` on the owner for any write (the row's `onOwner`). A chain resolves upward until an
 * entity that is not a part, or a part that declares the action itself (`permissions: [delete]` on a part gives it
 * its own `delete`).
 *
 * **A base that does not grant its kinds automatically** (`access: { grant_children_automatically: false }`): a base
 * operation that reaches a kind's row (`ACTIONS[action].onKindRows`: a delete, an update, `findKindById`, …) also
 * requires the row kind's own permission for that action, recorded with `onRowKind` (the discriminator and the kind's
 * value) so the check reads the row. So `nobody: [image.delete]` holds for a role granted `asset.delete` too.
 *
 * Pure: it reads the derived surface and the definitions it is handed, and no file.
 */

import {
	ACTIONS,
	ACTION_NAMES,
	UNGATED_SERVICE_KINDS,
	actionGatingUseCase,
	actionsGatingService,
	actionsReachingKindRows,
	isBuiltInAction,
	type ActionName,
} from '../../access/actions.js';
import { BASE_GRANTS_CHILDREN_BY_DEFAULT } from '../../schema/access-rules.js';
import { inheritanceChildrenOf, inheritsOf, type InheritanceChild } from '../../schema/inheritance.js';
import { ownsTarget } from '../../schema/relationship-kinds.js';
import { changesDisabledBy } from '../api/entity.js';
import type { ProjectApiSurface, YamlRef } from '../api/types.js';
import { accessIssue } from './issues.js';
import type {
	AccessEntity,
	AccessIssue,
	OperationRef,
	OperationRequirement,
	Permission,
	PermissionCatalog,
	Requirement,
} from './types.js';

/** What the catalog reads of an entity definition: raw YAML and the zod-parsed definition both satisfy it. */
export interface AccessEntityInput {
	entity: { name: string; context?: string };
	relationships?: Readonly<Record<string, { type: string; target: string }>> | null;
	inherits?: string | { base: string; as?: string };
	discriminator?: string;
	permissions?: readonly (string | { name: string; about?: string })[] | null;
	access?: { grant_children_automatically?: boolean } | null;
	/** Rows are only ever added, so an upsert of one changes nothing. */
	insert_only?: boolean;
}

interface Declared {
	name: string;
	about: string;
	index: number;
}

function declaredActions(def: AccessEntityInput): Declared[] {
	return (def.permissions ?? []).map((entry, index) =>
		typeof entry === 'string' ? { name: entry, about: '', index } : { name: entry.name, about: entry.about ?? '', index },
	);
}

/** The entity a part is `part_of`, or undefined. P1 (`validate-parts.ts`) holds a part to one owner. */
function ownerOf(def: AccessEntityInput): string | undefined {
	for (const rel of Object.values(def.relationships ?? {})) {
		if (ownsTarget(rel)) return rel.target;
	}
	return undefined;
}

/** Whether a grant on this base covers its kinds: its `access.grant_children_automatically`, else the default. */
function grantsChildren(def: AccessEntityInput): boolean {
	return def.access?.grant_children_automatically ?? BASE_GRANTS_CHILDREN_BY_DEFAULT;
}

export function permissionName(entity: string, action: string): string {
	return `${entity}.${action}`;
}

/**
 * The permission a read of `entity` checks: its own, or its owner's for a part. What a reader that passes no service (a
 * sync feed) asks the requester's grants for. It is the catalog's own requirement for the entity's `get`, which every
 * entity has, so no chain is resolved a second time.
 */
export function readPermissionOf(catalog: PermissionCatalog, entity: string): string {
	const get = catalog.requirements.find((r) => r.entity === entity && r.layer === 'service' && r.kind === 'get');
	// A base's `get` reads its own shape, so it has no requirement on a row's kind: one permission, on every call.
	const permission = get?.requires.find((q) => q.onRowKind === undefined)?.permission;
	if (permission === undefined) {
		throw new Error(
			`[codegen] '${entity}' has no permission to read it: it is not an entity. Entities: ` +
				`${catalog.entities.map((e) => e.name).join(', ') || 'none'}. A junction is read through one of its parents: ask for the parent's.`,
		);
	}
	return permission;
}

/** An input the validators refuse before the catalog runs: a bug if it gets here, so it is thrown, never skipped. */
function unreachable(message: string): never {
	throw new Error(`[codegen] access catalog: ${message}`);
}

export function derivePermissionCatalog(
	surface: ProjectApiSurface,
	definitions: Iterable<AccessEntityInput>,
): { catalog: PermissionCatalog; issues: AccessIssue[] } {
	const defs = new Map<string, AccessEntityInput>();
	for (const d of definitions) defs.set(d.entity.name, d);
	const names = [...defs.keys()].sort((a, b) => a.localeCompare(b));
	const issues: AccessIssue[] = [];

	const declared = new Map<string, Declared[]>(names.map((n) => [n, declaredActions(defs.get(n)!)]));
	const owners = new Map<string, string | undefined>(names.map((n) => [n, ownerOf(defs.get(n)!)]));
	const declares = (entity: string, action: string) => (declared.get(entity) ?? []).some((d) => d.name === action);

	/**
	 * The permission an operation gated by `action` on `entity` checks: the entity's own, or, for a part that has not
	 * declared the action itself, its owner's (`onOwner`), walking up the chain.
	 */
	const resolve = (entity: string, action: ActionName): { entity: string; action: ActionName; through: string[] } => {
		const through: string[] = [];
		let at = entity;
		let needs = action;
		for (;;) {
			const owner = owners.get(at);
			if (owner === undefined || declares(at, needs)) break;
			// P2 refuses a part whose owner has no YAML, P3 an ownership cycle (`validate-parts.ts`).
			if (!defs.has(owner)) unreachable(`${at} is a part of '${owner}', which has no definition`);
			if (through.includes(at)) unreachable(`the parts ${[...through, at].join(' → ')} own each other in a cycle`);
			through.push(at);
			needs = ACTIONS[needs].onOwner;
			at = owner;
		}
		return { entity: at, action: needs, through: through.length > 0 ? [...through, at] : [] };
	};

	/** Each base whose grant does not cover its kinds, with those kinds: its operations over their rows check them. */
	const kindsChecked = new Map<string, InheritanceChild[]>();
	for (const name of names) {
		const def = defs.get(name)!;
		if (typeof def.discriminator === 'string' && !grantsChildren(def)) {
			kindsChecked.set(name, inheritanceChildrenOf(name, defs.values()));
		}
	}

	// ── What each generated operation requires ──────────────────────────────
	const requirements: OperationRequirement[] = [];
	const ungated: PermissionCatalog['ungated'] = [];
	const gates = new Map<string, OperationRef[]>();
	const gate = (permission: string, op: OperationRef) => {
		const list = gates.get(permission) ?? [];
		// An upsert on a part checks its owner's `update` under both of its actions: one entry.
		if (!list.includes(op)) list.push(op);
		gates.set(permission, list);
	};
	const require = (op: OperationRef, actions: readonly ActionName[], reachingKindRows: readonly ActionName[]) => {
		const requires: Requirement[] = [];
		for (const action of actions) {
			const r = resolve(op.entity, action);
			const permission = permissionName(r.entity, r.action);
			gate(permission, op);
			if (requires.some((q) => q.permission === permission)) continue;
			requires.push({ permission, ...(r.through.length > 0 ? { through: r.through } : {}) });
		}
		const discriminator = defs.get(op.entity)!.discriminator;
		for (const action of reachingKindRows) {
			for (const kind of kindsChecked.get(op.entity) ?? []) {
				const r = resolve(kind.name, action);
				const permission = permissionName(r.entity, r.action);
				gate(permission, op);
				requires.push({
					permission,
					...(r.through.length > 0 ? { through: r.through } : {}),
					onRowKind: {
						discriminator: discriminator!,
						value: kind.as,
						entity: kind.name,
						label: `${permission} on a row whose ${discriminator} is ${kind.as}`,
					},
				});
			}
		}
		requirements.push({ ...op, requires });
	};

	for (const name of names) {
		const entity = surface.entities[name];
		if (!entity) unreachable(`the entity ${name} has a definition and no entry in the API surface`);
		// Asked of the definition: the surface doesn't say it when every write is off already.
		const onlyAdds = changesDisabledBy({ insert_only: defs.get(name)!.insert_only }) !== null;
		for (const m of entity.service.methods) {
			const op: OperationRef = { entity: name, layer: 'service', name: m.name, kind: m.kind };
			const gating = actionsGatingService(m.kind);
			// Its upsert adds a row or returns the one that is there as it is, so it needs `create` and no `update`.
			const actions = onlyAdds && m.kind === 'upsert_own' ? gating.filter((action) => action !== 'update') : gating;
			if (actions.length === 0) {
				// Listed whether or not it is emitted: an inherited base-class method can be called all the same.
				const reason = (UNGATED_SERVICE_KINDS as Readonly<Record<string, string>>)[m.kind];
				if (reason === undefined) unreachable(`the service method kind '${m.kind}' is in no ACTIONS row and not in UNGATED_SERVICE_KINDS`);
				ungated.push({ ...op, reason });
				continue;
			}
			if (!m.emitted) continue;
			require(op, actions, actionsReachingKindRows({ layer: 'service', kind: m.kind }));
		}
		for (const u of entity.useCases) {
			require(
				{ entity: name, layer: 'use_case', name: u.className, kind: u.kind },
				[actionGatingUseCase(u.kind)],
				actionsReachingKindRows({ layer: 'use_case', kind: u.kind }),
			);
		}
	}

	// ── The permissions ─────────────────────────────────────────────────────
	const permissions: Permission[] = [];
	for (const name of names) {
		const def = defs.get(name)!;
		const context = def.entity.context;
		const isPart = owners.get(name) !== undefined;
		const own = declared.get(name) ?? [];
		const yamlRef = (index: number): YamlRef => ({ doc: { kind: 'entity', name }, path: ['permissions', index] });

		for (const action of ACTION_NAMES) {
			const full = permissionName(name, action);
			const gated = gates.get(full) ?? [];
			const named = own.find((d) => d.name === action);
			// Only a part's naming of a built-in action means anything: it takes the action back from its owner.
			const decl = isPart ? named : undefined;
			if (named && !isPart) {
				issues.push(
					accessIssue(
						'reference',
						`entity ${name}: permissions[${named.index}]`,
						`'${action}' is a built-in action, so ${name} has ${full} whenever it has an operation ${action} gates. ` +
							`List only actions of your own (a part may name a built-in action to get its own permission for it).`,
					),
				);
			}
			if (decl && gated.length === 0) {
				issues.push(
					accessIssue(
						'reference',
						`entity ${name}: permissions[${decl.index}]`,
						`the part ${name} declares its own '${action}', but it has no generated operation ${action} gates, so ${full} would check nothing.`,
					),
				);
				continue;
			}
			if (gated.length === 0) continue;
			permissions.push({
				name: full,
				entity: name,
				action,
				builtIn: true,
				about: decl?.about || ACTIONS[action].about,
				...(context ? { context } : {}),
				origin: decl ? { from: 'yaml', at: yamlRef(decl.index) } : { from: 'action', action },
				gates: gated,
			});
		}
		for (const d of own) {
			if (isBuiltInAction(d.name)) continue;
			permissions.push({
				name: permissionName(name, d.name),
				entity: name,
				action: d.name,
				builtIn: false,
				about: d.about,
				...(context ? { context } : {}),
				origin: { from: 'yaml', at: yamlRef(d.index) },
				gates: [],
			});
		}
	}

	// ── The entities, as the table resolution reads them ────────────────────
	const entities: AccessEntity[] = names.map((name) => {
		const def = defs.get(name)!;
		const base = inheritsOf(def)?.base;
		const owner = owners.get(name);
		const isBase = typeof def.discriminator === 'string';
		return {
			name,
			...(def.entity.context ? { context: def.entity.context } : {}),
			...(owner ? { owner } : {}),
			...(base ? { base } : {}),
			children: isBase ? inheritanceChildrenOf(name, defs.values()).map((c) => c.name) : [],
			...(isBase ? { grantChildrenAutomatically: grantsChildren(def) } : {}),
			actions: permissions.filter((p) => p.entity === name).map((p) => p.action),
		};
	});

	return { catalog: { permissions, requirements, ungated, entities }, issues };
}
