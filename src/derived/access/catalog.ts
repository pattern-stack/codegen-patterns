/**
 * `derivePermissionCatalog` — every permission the project has, derived once from the API surface (ADR-049 §4,
 * ADR-046, ACCESS-1).
 *
 * A permission `<entity>.<action>` exists for one of two reasons, and carries which:
 *
 * 1. A generated operation needs it. Every use case and every emitted service method the surface lists is looked up
 *    in `ACTIONS` by kind; the actions that gate it are what it requires. So an entity with `generate: { writes:
 *    false }` has no write permissions: it has no write use cases, and nothing is hand-listed.
 * 2. The entity's YAML declares it (`permissions: [reassign]`), for a hand-written method.
 *
 * **Parts follow their owner.** A part's operation requires its owner's permission, never the part's own: `read` on
 * the owner for a read, `update` on the owner for any write (the row's `onOwner`). A chain resolves upward until an
 * entity that is not a part, or a part that declares the action itself (`permissions: [delete]` on a part gives it
 * its own `delete`).
 *
 * Pure: it reads the derived surface and the definitions it is handed, and no file.
 */

import { ACTIONS, ACTION_NAMES, UNGATED_SERVICE_KINDS, actionGatingUseCase, actionsGatingService, isBuiltInAction, type ActionName } from '../../access/actions.js';
import { inheritsOf } from '../../schema/inheritance.js';
import { ownsTarget } from '../../schema/relationship-kinds.js';
import type { ProjectApiSurface, YamlRef } from '../api/types.js';
import type {
	AccessEntity,
	AccessIssue,
	OperationRef,
	OperationRequirement,
	Permission,
	PermissionCatalog,
} from './types.js';

/** What the catalog reads of an entity definition: raw YAML and the zod-parsed definition both satisfy it. */
export interface AccessEntityInput {
	entity: { name: string; context?: string };
	relationships?: Readonly<Record<string, { type: string; target: string }>> | null;
	inherits?: string | { base: string; as?: string };
	discriminator?: string;
	permissions?: readonly (string | { name: string; about?: string })[] | null;
	access?: { grant_children_automatically?: boolean } | null;
}

/** A base's default: a grant on it covers its kinds (ADR-049 §4, "Children"). */
export const BASE_GRANTS_CHILDREN_BY_DEFAULT = true;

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

export function permissionName(entity: string, action: string): string {
	return `${entity}.${action}`;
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
		const visited = new Set<string>();
		for (;;) {
			const owner = owners.get(at);
			// The owner's YAML must be in the set (P2 refuses a part without one); an unknown owner stops the walk.
			if (owner === undefined || !defs.has(owner) || declares(at, needs) || visited.has(at)) break;
			visited.add(at);
			through.push(at);
			needs = ACTIONS[needs].onOwner;
			at = owner;
		}
		return { entity: at, action: needs, through: through.length > 0 ? [...through, at] : [] };
	};

	// ── What each generated operation requires ──────────────────────────────
	const requirements: OperationRequirement[] = [];
	const ungated: PermissionCatalog['ungated'] = [];
	const gates = new Map<string, OperationRef[]>();
	const require = (op: OperationRef, actions: readonly ActionName[]) => {
		const requires: string[] = [];
		let through: string[] = [];
		for (const action of actions) {
			const r = resolve(op.entity, action);
			const name = permissionName(r.entity, r.action);
			if (!requires.includes(name)) requires.push(name);
			if (r.through.length > 0) through = r.through;
			const list = gates.get(name) ?? [];
			list.push(op);
			gates.set(name, list);
		}
		requirements.push({ ...op, requires, ...(through.length > 0 ? { through } : {}) });
	};

	for (const name of names) {
		const entity = surface.entities[name];
		if (!entity) continue;
		for (const m of entity.service.methods) {
			if (!m.emitted) continue;
			const op: OperationRef = { entity: name, layer: 'service', name: m.name, kind: m.kind };
			const actions = actionsGatingService(m.kind);
			if (actions.length === 0) {
				const reason = (UNGATED_SERVICE_KINDS as Readonly<Record<string, string>>)[m.kind];
				ungated.push({ ...op, reason: reason ?? `no ACTIONS row gates the kind '${m.kind}'` });
				continue;
			}
			require(op, actions);
		}
		for (const u of entity.useCases) {
			require({ entity: name, layer: 'use_case', name: u.className, kind: u.kind }, [actionGatingUseCase(u.kind)]);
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
				issues.push({
					rule: 'reference',
					at: `entity ${name}: permissions[${named.index}]`,
					message:
						`'${action}' is a built-in action, so ${name} has ${full} whenever it has an operation ${action} gates. ` +
						`List only actions of your own (a part may name a built-in action to get its own permission for it).`,
				});
			}
			if (decl && gated.length === 0) {
				issues.push({
					rule: 'reference',
					at: `entity ${name}: permissions[${decl.index}]`,
					message: `the part ${name} declares its own '${action}', but it has no generated operation ${action} gates, so ${full} would check nothing.`,
				});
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
	const childrenOf = new Map<string, string[]>();
	for (const name of names) {
		const base = inheritsOf(defs.get(name)!)?.base;
		if (base) childrenOf.set(base, [...(childrenOf.get(base) ?? []), name]);
	}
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
			children: childrenOf.get(name) ?? [],
			...(isBase
				? { grantChildrenAutomatically: def.access?.grant_children_automatically ?? BASE_GRANTS_CHILDREN_BY_DEFAULT }
				: {}),
			actions: permissions.filter((p) => p.entity === name).map((p) => p.action),
		};
	});

	return { catalog: { permissions, requirements, ungated, entities }, issues };
}
