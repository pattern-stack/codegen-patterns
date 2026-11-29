/**
 * `resolveAccessTable` — role × permission, with where each tick came from (ADR-049 §4, ACCESS-1).
 *
 * Reads the `access:` and `contexts:` blocks of `codegen.config.yaml` against the permission catalog:
 *
 * - **Grants only add.** A role's grant is a grant set's name or a line; a line gives actions on one entity or on one
 *   context. `includes:` is the one inheritance, and only roles have it. Sets do not include sets (the schema).
 * - **A grant names only permissions that exist.** An unknown role, set, entity, context or action is an issue that
 *   names it and says what exists.
 * - **Children.** A grant on a base also ticks the same action on each kind that has it, unless the base says
 *   `access: { grant_children_automatically: false }`. A grant may name a context only when the config turns
 *   `contexts.<name>.grant_children_automatically` on; it then covers every entity in the context.
 * - **Nothing is open or closed by accident.** A permission no role is granted is a coverage issue unless
 *   `access.nobody` lists it; one that `nobody` lists and a role is granted is an issue too.
 *
 * With no `access:` block there are no roles and coverage is not checked (`configured: false`): nothing reads the
 * table yet (the check lands with ACCESS-2), so an absent block declares nothing rather than failing every project.
 *
 * Pure. Every issue is collected, so one run names them all.
 */

import { isBuiltInAction } from '../../access/actions.js';
import type { AccessConfig, ContextsConfig, GrantLine } from '../../schema/codegen-config.schema.js';
import { permissionName } from './catalog.js';
import type {
	AccessContext,
	AccessEntity,
	AccessIssue,
	AccessRole,
	AccessTable,
	GrantStep,
	PermissionCatalog,
	Tick,
} from './types.js';

/** A context's default: a grant lists its entities (ADR-049 §4, "Children"). */
export const CONTEXT_GRANTS_CHILDREN_BY_DEFAULT = false;

/** How each kind of step reads in a printed chain: `member ← do_the_work ← context work ← base communication`. */
const STEP_LABEL: Readonly<Record<GrantStep['kind'], (name: string) => string>> = {
	role: (name) => name,
	grant_set: (name) => name,
	context: (name) => `context ${name}`,
	base: (name) => `base ${name}`,
};

/** A tick's provenance as one line, the role first. */
export function formatChain(chain: readonly GrantStep[]): string {
	return chain.map((step) => STEP_LABEL[step.kind](step.name)).join(' ← ');
}

const list = (names: readonly string[]) => (names.length > 0 ? names.join(', ') : 'none');

export interface ResolveAccessInput {
	catalog: PermissionCatalog;
	/** The config's `access:` block; absent when the project declares none. */
	access?: AccessConfig;
	/** The config's `contexts:` block. */
	contexts?: ContextsConfig;
}

export function resolveAccessTable(input: ResolveAccessInput): { table: AccessTable; issues: AccessIssue[] } {
	const { catalog, access } = input;
	const issues: AccessIssue[] = [];
	const entities = new Map<string, AccessEntity>(catalog.entities.map((e) => [e.name, e]));
	const exists = new Set(catalog.permissions.map((p) => p.name));

	// ── Contexts: every `context:` an entity names, and every one the config names ──
	const contextNames = new Set<string>([
		...catalog.entities.flatMap((e) => (e.context ? [e.context] : [])),
		...Object.keys(input.contexts ?? {}),
	]);
	const contexts: AccessContext[] = [...contextNames].sort((a, b) => a.localeCompare(b)).map((name) => ({
		name,
		grantChildrenAutomatically: input.contexts?.[name]?.grant_children_automatically ?? CONTEXT_GRANTS_CHILDREN_BY_DEFAULT,
		declared: input.contexts !== undefined && Object.hasOwn(input.contexts, name),
		entities: catalog.entities.filter((e) => e.context === name).map((e) => e.name),
	}));
	const contextByName = new Map(contexts.map((c) => [c.name, c]));

	if (!access) {
		return {
			table: { configured: false, source: 'config', roles: [], grantSets: [], nobody: [], contexts, ticks: [] },
			issues,
		};
	}

	const roleNames = Object.keys(access.roles);
	const setNames = Object.keys(access.grant_sets);

	// role → permission → the chains that grant it
	const granted = new Map<string, Map<string, GrantStep[][]>>(roleNames.map((r) => [r, new Map()]));
	const tick = (role: string, permission: string, chain: GrantStep[]) => {
		const perms = granted.get(role)!;
		const chains = perms.get(permission) ?? [];
		const printed = formatChain(chain);
		if (!chains.some((c) => formatChain(c) === printed)) chains.push(chain);
		perms.set(permission, chains);
	};

	/** Tick `entity.action` for `role`, and the same action on each kind of a base that grants its children. */
	const tickEntity = (role: string, entity: AccessEntity, action: string, chain: GrantStep[]): number => {
		let ticked = 0;
		const own = permissionName(entity.name, action);
		if (exists.has(own)) {
			tick(role, own, chain);
			ticked++;
		}
		if (entity.grantChildrenAutomatically) {
			for (const childName of entity.children) {
				const child = permissionName(childName, action);
				if (!exists.has(child)) continue;
				tick(role, child, [...chain, { kind: 'base', name: entity.name }]);
				ticked++;
			}
		}
		return ticked;
	};

	const expandLine = (role: string, line: GrantLine, chain: GrantStep[], at: string) => {
		if ('entity' in line) {
			const entity = entities.get(line.entity);
			if (!entity) {
				issues.push({ rule: 'reference', at, message: `grants on the entity '${line.entity}', which does not exist. Entities: ${list([...entities.keys()])}.` });
				return;
			}
			for (const action of line.actions) {
				if (tickEntity(role, entity, action, chain) > 0) continue;
				const childActions = entity.grantChildrenAutomatically
					? entity.children.flatMap((c) => (entities.get(c)?.actions ?? []).map((a) => permissionName(c, a)))
					: [];
				issues.push({
					rule: 'reference',
					at,
					message:
						`grants ${permissionName(line.entity, action)}, which does not exist. ${line.entity} has: ` +
						`${list(entity.actions.map((a) => permissionName(line.entity, a)))}` +
						(childActions.length > 0 ? `; its kinds have: ${list(childActions)}` : '') +
						'.',
				});
			}
			return;
		}
		const context = contextByName.get(line.context);
		if (!context || (!context.declared && context.entities.length === 0)) {
			issues.push({ rule: 'reference', at, message: `grants on the context '${line.context}', which no entity is in and \`contexts:\` does not name. Contexts: ${list(contexts.map((c) => c.name))}.` });
			return;
		}
		if (!context.grantChildrenAutomatically) {
			issues.push({
				rule: 'reference',
				at,
				message:
					`grants on the context '${line.context}', which does not grant its entities automatically. List its entities ` +
					`(${list(context.entities)}), or set \`contexts: { ${line.context}: { grant_children_automatically: true } }\` ` +
					'so the grant also covers entities added to it later.',
			});
			return;
		}
		const members = context.entities.map((n) => entities.get(n)!);
		const step: GrantStep = { kind: 'context', name: line.context };
		for (const action of line.actions) {
			let ticked = 0;
			for (const entity of members) ticked += tickEntity(role, entity, action, [...chain, step]);
			// A context may have no entity with the action yet (a new project); a built-in action is still a real one.
			if (ticked === 0 && !isBuiltInAction(action)) {
				issues.push({
					rule: 'reference',
					at,
					message: `grants '${action}' on the context '${line.context}', but no entity in it has that action. Its actions: ${list([...new Set(members.flatMap((e) => e.actions))])}.`,
				});
			}
		}
	};

	// ── Each role's own grants ──────────────────────────────────────────────
	for (const [roleName, role] of Object.entries(access.roles)) {
		const self: GrantStep = { kind: 'role', name: roleName };
		role.grants.forEach((grant, i) => {
			const at = `access.roles.${roleName}.grants[${i}]`;
			if (typeof grant !== 'string') {
				expandLine(roleName, grant, [self], at);
				return;
			}
			const set = access.grant_sets[grant];
			if (!set) {
				issues.push({ rule: 'reference', at, message: `names the grant set '${grant}', which does not exist. Grant sets: ${list(setNames)}.` });
				return;
			}
			set.grants.forEach((line, j) =>
				expandLine(roleName, line, [self, { kind: 'grant_set', name: grant }], `access.grant_sets.${grant}.grants[${j}]`),
			);
		});
	}
	// A grant set no role names is still checked, so a typo in it is found before a role starts using it.
	for (const [setName, set] of Object.entries(access.grant_sets)) {
		if (Object.values(access.roles).some((r) => r.grants.includes(setName))) continue;
		const scratch = '\u0000unused';
		granted.set(scratch, new Map());
		set.grants.forEach((line, j) => expandLine(scratch, line, [], `access.grant_sets.${setName}.grants[${j}]`));
		granted.delete(scratch);
	}

	// ── `includes:`: a role has every grant of the roles it includes ────────
	const own = new Map([...granted].map(([role, perms]) => [role, new Map(perms)]));
	const inherit = (root: string, at: string, path: readonly string[]) => {
		access.roles[at]!.includes.forEach((included, i) => {
			const where = `access.roles.${at}.includes[${i}]`;
			if (!Object.hasOwn(access.roles, included)) {
				issues.push({ rule: 'reference', at: where, message: `includes the role '${included}', which does not exist. Roles: ${list(roleNames)}.` });
				return;
			}
			if (path.includes(included)) {
				// Reported where the cycle closes on the role being resolved; each role of a cycle reports its own.
				if (included === root) {
					issues.push({ rule: 'reference', at: where, message: `roles include each other in a cycle: ${[...path, included].join(' → ')}.` });
				}
				return;
			}
			const prefix: GrantStep[] = path.map((name) => ({ kind: 'role', name }));
			for (const [permission, chains] of own.get(included)!) {
				for (const chain of chains) tick(root, permission, [...prefix, ...chain]);
			}
			inherit(root, included, [...path, included]);
		});
	};
	for (const roleName of roleNames) inherit(roleName, roleName, [roleName]);

	// ── `default_role`, `nobody`, coverage ──────────────────────────────────
	if (access.default_role !== undefined && !Object.hasOwn(access.roles, access.default_role)) {
		issues.push({ rule: 'reference', at: 'access.default_role', message: `names the role '${access.default_role}', which does not exist. Roles: ${list(roleNames)}.` });
	}
	const order = new Map(catalog.permissions.map((p, i) => [p.name, i]));
	const grantedBy = (permission: string) => roleNames.filter((r) => granted.get(r)!.has(permission));
	access.nobody.forEach((permission, i) => {
		const at = `access.nobody[${i}]`;
		if (!exists.has(permission)) {
			issues.push({ rule: 'reference', at, message: `lists ${permission}, which does not exist.` });
			return;
		}
		const roles = grantedBy(permission);
		if (roles.length > 0) {
			issues.push({ rule: 'reference', at, message: `lists ${permission} as granted to nobody, but ${list(roles)} ${roles.length === 1 ? 'is' : 'are'} granted it. Remove one or the other.` });
		}
	});
	const nobody = new Set(access.nobody);
	for (const permission of catalog.permissions) {
		if (nobody.has(permission.name) || grantedBy(permission.name).length > 0) continue;
		const entity = entities.get(permission.entity);
		const context = entity?.context ? contextByName.get(entity.context) : undefined;
		const open = contexts.filter((c) => c.grantChildrenAutomatically).map((c) => c.name);
		// An entity in no context is granted by name; a context a grant already covers is the other way to cover it.
		const otherWay = context?.grantChildrenAutomatically
			? `, or \`{ context: ${context.name}, actions: [${permission.action}] }\``
			: !entity?.context && open.length > 0
				? `, or put ${permission.entity} in a context a grant covers (\`context: ${open[0]}\`)`
				: '';
		issues.push({
			rule: 'coverage',
			at: permission.name,
			message:
				`${permission.name} is granted to no role. Grant it (\`{ entity: ${permission.entity}, actions: [${permission.action}] }\` ` +
				`in a role or a grant set${otherWay}), or list it under \`access.nobody\`.`,
		});
	}

	// A grant set several roles name is expanded once per role, and an included role is walked once per includer, so
	// an issue can be found more than once: keep the first of each.
	const seenIssues = new Set<string>();
	const distinct = issues.filter((issue) => {
		const key = `${issue.at}\n${issue.message}`;
		if (seenIssues.has(key)) return false;
		seenIssues.add(key);
		return true;
	});

	const roles: AccessRole[] = roleNames.map((name) => ({
		name,
		about: access.roles[name]!.about,
		includes: access.roles[name]!.includes,
		default: access.default_role === name,
		permissions: [...granted.get(name)!.keys()].sort((a, b) => order.get(a)! - order.get(b)!),
	}));
	const ticks: Tick[] = roles.flatMap((role) =>
		role.permissions.map((permission) => ({
			role: role.name,
			permission,
			scope: 'all' as const,
			via: [...granted.get(role.name)!.get(permission)!].sort((a, b) => a.length - b.length || formatChain(a).localeCompare(formatChain(b))),
		})),
	);

	return {
		table: {
			configured: true,
			source: 'config',
			roles,
			grantSets: setNames.map((name) => ({ name, about: access.grant_sets[name]!.about })),
			...(access.default_role !== undefined ? { defaultRole: access.default_role } : {}),
			nobody: [...access.nobody],
			contexts,
			ticks,
		},
		issues: distinct,
	};
}
