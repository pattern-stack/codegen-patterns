/**
 * `derivePermissionCatalog` — every permission the project has, derived once from the API surface (ADR-049 §4,
 * ADR-046, ACCESS-1).
 *
 * A permission `<entity>.<action>` exists for one of two reasons, and carries which:
 *
 * 1. A generated operation needs it. Every use case and every service method the surface lists is looked up
 *    in `ACTIONS` by kind; the actions that gate it are what it requires. So an entity with `generate: { writes:
 *    false }` has no write permissions unless a generated write on it still exists (a writable part's, a junction's
 *    fan-out, a natural-key upsert): it has no write use cases, and nothing is hand-listed.
 * 2. The entity's YAML declares it (`permissions: [reassign]`), for a hand-written method.
 *
 * What an operation asks for (a part follows its owner, a base may ask for its row's kind too) is `requirementsFor`
 * (`requirements.ts`), which a service's render reads as well.
 *
 * Pure: it reads the derived surface and the definitions it is handed, and no file.
 */

import { ACTIONS, ACTION_NAMES, UNGATED_SERVICE_KINDS, isBuiltInAction, type ActionName } from '../../access/actions.js';
import { camelCase } from '../../config/file-naming.js';
import { grantsItsKinds } from '../../schema/access-rules.js';
import { inheritanceChildrenOf, inheritsOf } from '../../schema/inheritance.js';
import type { ProjectApiSurface, ServiceMethod, YamlRef } from '../api/types.js';
import { EAV_FIELD_VALUE_ENTITY } from '../wiring/classes.js';
import { accessIssue } from './issues.js';
import { permissionName, requirementsFor, unreachable, type AccessEntityInput } from './requirements.js';
import type {
	AccessEntity,
	AccessIssue,
	OperationRef,
	OperationRequirement,
	Permission,
	PermissionCatalog,
} from './types.js';

/**
 * The permissions a read of `entity` checks, all of them: its own, or its owner's for a part. What "What a read also shows"
 * goes by. (A live feed gives every row of a table, so it asks for `ofEveryRow`.) It is the catalog's own requirement for the entity's `get`, which
 * every entity has, so no chain is resolved a second time.
 */
export function readPermissionsOf(catalog: PermissionCatalog, entity: string): [string, ...string[]] {
	const get = catalog.requirements.find((r) => r.entity === entity && r.layer === 'service' && r.kind === 'get');
	// A base's `get` reads its own shape, so it has no requirement on a row's kind.
	const permissions = (get?.requires ?? []).filter((q) => q.onRowKind === undefined).map((q) => q.permission);
	if (permissions.length === 0) {
		throw new Error(
			`[codegen] '${entity}' has no permission to read it: it is not an entity. Entities: ` +
				`${catalog.entities.map((e) => e.name).join(', ') || 'none'}. A junction is read through one of its parents: ask for the parent's.`,
		);
	}
	return permissions as [string, ...string[]];
}

export function derivePermissionCatalog(
	surface: ProjectApiSurface,
	definitions: Iterable<AccessEntityInput>,
): { catalog: PermissionCatalog; issues: AccessIssue[] } {
	const defs = new Map<string, AccessEntityInput>();
	for (const d of definitions) defs.set(d.entity.name, d);
	const names = [...defs.keys()].sort((a, b) => a.localeCompare(b));
	const issues: AccessIssue[] = [];

	const requirementsOf = requirementsFor(defs.values());

	// ── What each generated operation requires ──────────────────────────────
	const requirements: OperationRequirement[] = [];
	const ungated: PermissionCatalog['ungated'] = [];
	const gates = new Map<string, OperationRef[]>();
	const gate = (permission: string, op: OperationRef) => {
		const list = gates.get(permission) ?? [];
		if (!list.includes(op)) list.push(op);
		gates.set(permission, list);
	};
	const require = (op: OperationRef, requires: OperationRequirement['requires']) => {
		for (const q of requires) gate(q.permission, op);
		requirements.push({ ...op, requires });
	};

	/**
	 * A capability's method that changes or removes rows of a base whose kinds are asked for separately. What it does with a
	 * row is the capability's, so no line codegen prints can say which kind to ask for, and it would ask for the base's alone.
	 */
	const goesRoundKinds = (base: string, service: string, m: ServiceMethod): AccessIssue[] => {
		const action = m.action!;
		const kinds = ACTIONS[action].writes && ACTIONS[action].onKindRows.service.length > 0 ? requirementsOf.kindsAsked(base, action) : [];
		if (kinds.length === 0) return [];
		const own = requirementsOf.of(base, action);
		const missing = [...new Set(kinds.flatMap((kind) => requirementsOf.of(kind.name, action)))].filter((p) => !own.includes(p));
		const capability = m.origin.from === 'capability' ? m.origin.capability : '';
		return [
			accessIssue(
				'kind_unasked',
				`entity ${base}: patterns`,
				`${m.name}(), from the capability '${capability}', is an '${action}' and asks for ${own.join(' and ')} alone. A row of ${base} may be of the kind ` +
					`${kinds.map((kind) => kind.name).join(' or ')}, where ${missing.join(' or ')} has to be asked for too, and codegen can't tell which rows it reaches. ` +
					`Take '${m.name}' out of the capability's forwarderMethods, which takes it off every entity that has '${capability}', or give ${base} a second capability without it. Then write it on a subclass of ${service}: ` +
					`${own.map((p) => `this.access.require('${p}')`).join(', ')}, then the same for the kind of each row (this.repository.kindOf(id)), before it writes.`,
			),
		];
	};

	for (const name of names) {
		const entity = surface.entities[name];
		if (!entity) unreachable(`the entity ${name} has a definition and no entry in the API surface`);
		for (const m of entity.service.methods) {
			const op: OperationRef = { entity: name, layer: 'service', name: m.name, kind: m.kind };
			const requires = requirementsOf.ofMethod(name, m);
			if (requires === null) {
				// Listed whether or not it is emitted: an inherited base-class method can be called all the same.
				const reason = (UNGATED_SERVICE_KINDS as Readonly<Record<string, string>>)[m.kind];
				if (reason === undefined) unreachable(`the service method kind '${m.kind}' is in no ACTIONS row and not in UNGATED_SERVICE_KINDS`);
				ungated.push({ ...op, reason });
				continue;
			}
			require(op, requires);
			if (m.kind === 'capability_forwarder') issues.push(...goesRoundKinds(name, entity.service.className, m));
		}
		for (const u of entity.useCases) {
			require({ entity: name, layer: 'use_case', name: u.className, kind: u.kind }, requirementsOf.ofUseCase(name, u.kind));
		}
	}

	// ── The permissions ─────────────────────────────────────────────────────
	const permissions: Permission[] = [];
	const withFields = names.filter((name) => defs.get(name)!.eav === true);
	const noteOf = (name: string, action: ActionName): Pick<Permission, 'note'> => {
		const owner = requirementsOf.ownerOf(name);
		// A cascade: the parts go with the row they are part of, and nobody is asked about each.
		if (action === 'delete' && owner !== undefined && inheritsOf(defs.get(name)!)?.base !== owner) {
			return { note: `Deleting the ${owner} takes it too, and asks for ${requirementsOf.of(owner, 'delete').join(' and ')} alone.` };
		}
		if (name === EAV_FIELD_VALUE_ENTITY && action !== 'read' && withFields.length > 0) {
			return { note: `It saves the custom fields of any ${withFields.join(' or ')}, by its id, whoever may change that record.` };
		}
		return {};
	};
	for (const name of names) {
		const def = defs.get(name)!;
		const context = def.entity.context;
		const owner = requirementsOf.ownerOf(name);
		const isPart = owner !== undefined;
		const own = requirementsOf.declaredBy(name);
		const yamlRef = (index: number): YamlRef => ({ doc: { kind: 'entity', name }, path: ['permissions', index] });

		for (const action of ACTION_NAMES) {
			const full = permissionName(name, action);
			const gated = gates.get(full) ?? [];
			const named = own.find((d) => d.name === action);
			if (named && action === 'read' && requirementsOf.readComesWithOwner(name)) {
				issues.push(
					accessIssue(
						'reference',
						`entity ${name}: permissions[${named.index}]`,
						inheritsOf(def)?.base === owner
							? `a ${name} is a ${owner}, which is read by whoever may read what it is a part of, so ${name} has no read of its own. ` +
									`Drop the line, or give ${owner} 'access: { grant_children_automatically: false }': each kind then has permissions of its own, asked for beside the owner's.`
							: `${name} is a part, read with the permission of its ${owner}. Only a log (insert_only) or a version can have a read ` +
									'permission of its own. Make it an entity of its own, or drop the line.',
					),
				);
				continue;
			}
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
				...noteOf(name, action),
				...(context ? { context } : {}),
				origin: decl ? { from: 'yaml', at: yamlRef(decl.index) } : { from: 'action', action },
				gates: gated,
			});
		}
		for (const d of own) {
			if (isBuiltInAction(d.name)) continue;
			// `publish` beside a version's own `publish()`: the table would promise what the operation never asks.
			const generated = requirements.find((r) => r.entity === name && r.layer === 'service' && r.name === camelCase(d.name));
			if (generated) {
				issues.push(
					accessIssue(
						'reference',
						`entity ${name}: permissions[${d.index}]`,
						`codegen generates ${generated.name}() for ${name}, and it checks ${[...new Set(generated.requires.map((q) => q.permission))].join(' and ')}, ` +
							`so a permission '${d.name}' would check nothing. Name an action of your own, or drop the line.`,
					),
				);
				continue;
			}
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
	const asksOf = (name: string): Pick<AccessEntity, 'asks'> => {
		const asks = ACTION_NAMES.map((action) => [action, requirementsOf.of(name, action)] as const).filter(([action, all]) => all.length > 1 || all[0] !== permissionName(name, action));
		return asks.length > 0 ? { asks: Object.fromEntries(asks) } : {};
	};
	const entities: AccessEntity[] = names.map((name) => {
		const def = defs.get(name)!;
		const base = inheritsOf(def)?.base;
		const owner = requirementsOf.ownerOf(name);
		const isBase = typeof def.discriminator === 'string';
		return {
			name,
			...(def.entity.context ? { context: def.entity.context } : {}),
			...(owner ? { owner } : {}),
			...asksOf(name),
			...(base ? { base } : {}),
			children: isBase ? inheritanceChildrenOf(name, defs.values()).map((c) => c.name) : [],
			...(isBase ? { grantChildrenAutomatically: grantsItsKinds(def) } : {}),
			actions: permissions.filter((p) => p.entity === name).map((p) => p.action),
		};
	});

	return { catalog: { permissions, requirements, ungated, entities }, issues };
}
