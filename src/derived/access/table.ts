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
 *   `contexts.<name>.grant_children_automatically` on; it then covers exactly the entities that say `context: <name>`,
 *   whatever their base says (a kind is in a context by its own `context:`, and only a grant on the entity itself
 *   reaches through a base to its kinds).
 * - **Nothing is open or closed by accident.** A permission no role is granted is a coverage issue unless
 *   `access.nobody` lists it; one that `nobody` lists and a role is granted is an issue too. A project with
 *   permissions and no `access:` block grants none of them, which is one coverage issue.
 *
 * Pure. Every issue is collected, so one run names them all.
 */

import { DEFAULT_ROLE_SOURCE, SYSTEM_ROLE, TENANT_LEVEL, type RoleSourceName } from '../../../runtime/access/names.js';
import { ACTIONS, isBuiltInAction } from '../../access/actions.js';
import { CONTEXT_GRANTS_CHILDREN_BY_DEFAULT } from '../../schema/access-rules.js';
import type { AccessConfig, ContextsConfig, GrantLine } from '../../schema/codegen-config.schema.js';
import { permissionName } from './catalog.js';
import { accessIssue } from './issues.js';
import type {
	AccessContext,
	AccessEntity,
	AccessIssue,
	AccessRole,
	AccessTable,
	CoverageState,
	GrantStep,
	PermissionCatalog,
	Tick,
} from './types.js';

/** How each kind of step reads in a printed chain: `member ← do_the_work ← context work ← base communication`. */
const STEP_LABEL: Readonly<Record<GrantStep['kind'], (name: string) => string>> = {
	role: (name) => name,
	grant_set: (name) => name,
	context: (name) => `context ${name}`,
	base: (name) => `base ${name}`,
};

/** A tick's provenance as one line, the role first: the `label` every printer shows. */
export function formatChain(chain: readonly GrantStep[]): string {
	return chain.map((step) => STEP_LABEL[step.kind](step.name)).join(' ← ');
}

const list = (names: readonly string[]) => (names.length > 0 ? names.join(', ') : 'none');

/** The project's role source: `access.role_source`, or the default with no `access:` block. The one reader of the key. */
export function roleSourceOf(access: Pick<AccessConfig, 'role_source'> | null | undefined): RoleSourceName {
	return access?.role_source ?? DEFAULT_ROLE_SOURCE;
}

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

	// A `contexts:` entry no entity is in reaches nothing: a typo, or a context whose entities are not written yet. A
	// project with no entity at all (a new one) has nothing in any context, so it is not told.
	if (catalog.entities.length > 0) {
		const used = list([...new Set(catalog.entities.flatMap((e) => (e.context ? [e.context] : [])))].sort());
		for (const c of contexts) {
			if (!c.declared || c.entities.length > 0) continue;
			issues.push(
				accessIssue(
					'unused',
					`contexts.${c.name}`,
					`no entity is in the context '${c.name}', so a grant on it covers nothing. Contexts your entities are in: ${used}. ` +
						`Put an entity in it (\`context: ${c.name}\`), or remove the entry.`,
				),
			);
		}
	}

	const coverageOf = (state: (permission: string) => CoverageState) =>
		catalog.permissions.map((p) => ({ permission: p.name, state: state(p.name) }));

	if (!access) {
		if (catalog.permissions.length > 0) {
			issues.push(
				accessIssue(
					'coverage',
					'access',
					`codegen.config.yaml has no \`access:\` block, so none of the ${catalog.permissions.length} permissions is granted to a role. ` +
						'Add the block: roles and their grants, and `nobody` for a permission no role is granted (`codegen project init` writes a starting one).',
				),
			);
		}
		return {
			table: {
				configured: false,
				source: roleSourceOf(access),
				roles: [],
				grantSets: [],
				nobody: [],
				contexts,
				ticks: [],
				coverage: coverageOf(() => 'ungranted'),
			},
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

	/** Tick `entity.action` for `role`; through a grant on the entity itself, also each kind of a base that grants its kinds. */
	const tickEntity = (role: string, entity: AccessEntity, action: string, chain: GrantStep[], throughBase: boolean): number => {
		let ticked = 0;
		const own = permissionName(entity.name, action);
		if (exists.has(own)) {
			tick(role, own, chain);
			ticked++;
		}
		if (throughBase && entity.grantChildrenAutomatically) {
			for (const childName of entity.children) {
				const child = permissionName(childName, action);
				if (!exists.has(child)) continue;
				tick(role, child, [...chain, { kind: 'base', name: entity.name }]);
				ticked++;
			}
		}
		return ticked;
	};

	/** The entity a part's operations check, for a part granted an action it does not have: its top owner. */
	const ownerAnswer = (entity: AccessEntity, action: string): string => {
		if (entity.owner === undefined || !isBuiltInAction(action)) return '';
		let at = entity;
		let needs: keyof typeof ACTIONS = action;
		while (at.owner !== undefined && entities.has(at.owner) && !at.actions.includes(needs)) {
			needs = ACTIONS[needs].onOwner;
			at = entities.get(at.owner)!;
		}
		return ` ${entity.name} is a part of ${entity.owner}, and its operations check its owner's permissions: grant ${permissionName(at.name, needs)}.`;
	};

	const expandLine = (role: string, line: GrantLine, chain: GrantStep[], at: string) => {
		if ('entity' in line) {
			const entity = entities.get(line.entity);
			if (!entity) {
				issues.push(accessIssue('reference', at, `grants on the entity '${line.entity}', which does not exist. Entities: ${list([...entities.keys()])}.`));
				return;
			}
			for (const action of line.actions) {
				if (tickEntity(role, entity, action, chain, true) > 0) continue;
				const childActions = entity.grantChildrenAutomatically
					? entity.children.flatMap((c) => (entities.get(c)?.actions ?? []).map((a) => permissionName(c, a)))
					: [];
				issues.push(
					accessIssue(
						'reference',
						at,
						`grants ${permissionName(line.entity, action)}, which does not exist. ${line.entity} has: ` +
							`${list(entity.actions.map((a) => permissionName(line.entity, a)))}` +
							(childActions.length > 0 ? `; its kinds have: ${list(childActions)}` : '') +
							'.' +
							ownerAnswer(entity, action),
					),
				);
			}
			return;
		}
		const context = contextByName.get(line.context);
		if (!context) {
			issues.push(
				accessIssue(
					'reference',
					at,
					`grants on the context '${line.context}', which no entity is in and \`contexts:\` does not name. Contexts: ${list(contexts.map((c) => c.name))}.`,
				),
			);
			return;
		}
		if (!context.grantChildrenAutomatically) {
			issues.push(
				accessIssue(
					'reference',
					at,
					`grants on the context '${line.context}', which does not grant its entities automatically. List its entities ` +
						`(${list(context.entities)}), or set \`contexts: { ${line.context}: { grant_children_automatically: true } }\` ` +
						'so the grant also covers entities added to it later.',
				),
			);
			return;
		}
		const members = context.entities.map((n) => entities.get(n)!);
		const step: GrantStep = { kind: 'context', name: line.context };
		for (const action of line.actions) {
			let ticked = 0;
			for (const entity of members) ticked += tickEntity(role, entity, action, [...chain, step], false);
			// A context may have no entity with the action yet (a new project); a built-in action is still a real one.
			if (ticked === 0 && !isBuiltInAction(action)) {
				issues.push(
					accessIssue(
						'reference',
						at,
						`grants '${action}' on the context '${line.context}', but no entity in it has that action. Its actions: ${list([...new Set(members.flatMap((e) => e.actions))])}.`,
					),
				);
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
				issues.push(accessIssue('reference', at, `names the grant set '${grant}', which does not exist. Grant sets: ${list(setNames)}.`));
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
	// Each role's own chains, copied down to the arrays: `tick` below adds to a role's chain lists, and an included
	// role's must stay its own grants only (a cycle would otherwise read back what it just added).
	const own = new Map([...granted].map(([role, perms]) => [role, new Map([...perms].map(([p, chains]) => [p, [...chains]]))]));
	const inherit = (root: string, at: string, path: readonly string[]) => {
		access.roles[at]!.includes.forEach((included, i) => {
			const where = `access.roles.${at}.includes[${i}]`;
			if (!Object.hasOwn(access.roles, included)) {
				issues.push(accessIssue('reference', where, `includes the role '${included}', which does not exist. Roles: ${list(roleNames)}.`));
				return;
			}
			if (path.includes(included)) {
				// Reported where the cycle closes on the role being resolved; each role of a cycle reports its own.
				if (included === root) {
					issues.push(accessIssue('reference', where, `roles include each other in a cycle: ${[...path, included].join(' → ')}.`));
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
		issues.push(accessIssue('reference', 'access.default_role', `names the role '${access.default_role}', which does not exist. Roles: ${list(roleNames)}.`));
	}
	if (access.default_role === SYSTEM_ROLE) {
		issues.push(
			accessIssue(
				'reference',
				'access.default_role',
				`names '${SYSTEM_ROLE}', the role the app's own work runs as. It grants nothing to anybody else. Name a role people have, or leave it out.`,
			),
		);
	}
	const order = new Map(catalog.permissions.map((p, i) => [p.name, i]));
	const grantedBy = (permission: string) => roleNames.filter((r) => granted.get(r)!.has(permission));
	access.nobody.forEach((permission, i) => {
		const at = `access.nobody[${i}]`;
		if (!exists.has(permission)) {
			issues.push(accessIssue('reference', at, `lists ${permission}, which does not exist.`));
			return;
		}
		const roles = grantedBy(permission);
		if (roles.length > 0) {
			issues.push(
				accessIssue(
					'reference',
					at,
					`lists ${permission} as granted to nobody, but ${list(roles)} ${roles.length === 1 ? 'is' : 'are'} granted it. Remove one or the other.`,
				),
			);
		}
	});
	const nobody = new Set(access.nobody);
	const stateOf = (permission: string): CoverageState =>
		grantedBy(permission).length > 0 ? 'granted' : nobody.has(permission) ? 'nobody' : 'ungranted';
	for (const permission of catalog.permissions) {
		if (stateOf(permission.name) !== 'ungranted') continue;
		const entity = entities.get(permission.entity);
		const context = entity?.context ? contextByName.get(entity.context) : undefined;
		const open = contexts.filter((c) => c.grantChildrenAutomatically).map((c) => c.name);
		// An entity in no context is granted by name; a context a grant already covers is the other way to cover it.
		const otherWay = context?.grantChildrenAutomatically
			? `, or \`{ context: ${context.name}, actions: [${permission.action}] }\``
			: !entity?.context && open.length > 0
				? `, or put ${permission.entity} in a context a grant covers (\`context: ${open[0]}\`)`
				: '';
		issues.push(
			accessIssue(
				'coverage',
				permission.name,
				`${permission.name} is granted to no role. Grant it (\`{ entity: ${permission.entity}, actions: [${permission.action}] }\` ` +
					`in a role or a grant set${otherWay}), or list it under \`access.nobody\`.`,
			),
		);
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
			levels: [TENANT_LEVEL],
			via: granted
				.get(role.name)!
				.get(permission)!
				.map((steps) => ({ steps, label: formatChain(steps) }))
				.sort((a, b) => a.steps.length - b.steps.length || a.label.localeCompare(b.label)),
		})),
	);

	return {
		table: {
			configured: true,
			source: roleSourceOf(access),
			roles,
			grantSets: setNames.map((name) => ({ name, about: access.grant_sets[name]!.about })),
			...(access.default_role !== undefined ? { defaultRole: access.default_role } : {}),
			nobody: [...access.nobody],
			contexts,
			ticks,
			coverage: coverageOf(stateOf),
		},
		issues: distinct,
	};
}
