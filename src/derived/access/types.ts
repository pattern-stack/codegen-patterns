/**
 * The derived access model (ADR-049 §4, ACCESS-1): the permission catalog and the resolved role × permission table,
 * each entry with the declaration that caused it (ADR-046).
 *
 * Types only: zero runtime imports, so Studio's contract (`src/studio/shared/api.ts`) can re-export them.
 *
 * Left room for, not built (ADR-049): a grant limited to some of the rows (`Tick.levels` has one value today), a role
 * source other than the config file (`AccessTable.source`), sharing one record, and field-level permissions.
 */

import type { RoleSourceName, RowLevel } from '../../../runtime/access/names.js';

import type { YamlRef } from '../api/types.js';

/** A generated operation a permission gates: a service method, or a use case (what a surface calls today). */
export interface OperationRef {
	entity: string;
	layer: 'service' | 'use_case';
	/** The method's name, or the use case's class name. */
	name: string;
	/** Its derived kind (`ServiceMethod['kind']` / `UseCase['kind']`). */
	kind: string;
}

/** Why a permission exists. */
export type PermissionOrigin =
	/** An `ACTIONS` row gates at least one generated operation. */
	| { from: 'action'; action: string }
	/** The entity's YAML declares it (`permissions:`), for its hand-written methods. */
	| { from: 'yaml'; at: YamlRef };

/** One atomic permission: `<entity>.<action>`. */
export interface Permission {
	name: string;
	entity: string;
	action: string;
	/** Whether the action is a row of `ACTIONS`; `false` for one the entity declared. */
	builtIn: boolean;
	/** What it means, in plain words: the `ACTIONS` row's, or the declaration's `about:`. */
	about: string;
	/** The entity's `context:`, when it has one. */
	context?: string;
	origin: PermissionOrigin;
	/**
	 * The generated operations that check it: its own entity's, its parts', and, for a kind of a base that does not
	 * grant its kinds automatically, the base's operations that reach the kind's rows. Empty for a declared action.
	 */
	gates: OperationRef[];
}

/** One permission an operation checks, and when. */
export interface Requirement {
	permission: string;
	/** The part → owner path, when the permission is an owner's (a part follows its owner). */
	through?: string[];
	/**
	 * Checked only on a row of one kind: a base's operation that reaches its kinds' rows, when the base does not grant
	 * its kinds automatically (`ACTIONS[action].onKindRows`). The check reads the row's `discriminator` column: a row
	 * whose value is `value` needs this permission too. Absent: checked on every call.
	 */
	onRowKind?: {
		discriminator: string;
		value: string;
		entity: string;
		/** `image.delete on a row whose kind is image`: what every printer shows for this requirement. */
		label: string;
	};
}

/** What one generated operation checks. */
export interface OperationRequirement extends OperationRef {
	requires: Requirement[];
}

/** What the table resolution needs to know about an entity, beside its permissions. */
export interface AccessEntity {
	name: string;
	context?: string;
	/** The entity this one is a part of (`part_of`), when it is a part. */
	owner?: string;
	/** A family child's base (`inherits:`). */
	base?: string;
	/** A base's kinds that have their own entity, in kind-value order (`inheritanceChildrenOf`). */
	children: string[];
	/**
	 * On a base: whether a grant on it covers the same action on each child (`access.grant_children_automatically`,
	 * default true). Absent on an entity that is not a base.
	 */
	grantChildrenAutomatically?: boolean;
	/** The actions it has a permission for, in catalog order. */
	actions: string[];
}

export interface PermissionCatalog {
	/** In entity-name order, then `ACTIONS` order, then the order declared. */
	permissions: Permission[];
	/** Every gated generated operation and what it checks, in surface order. */
	requirements: OperationRequirement[];
	/**
	 * The service methods no `ACTIONS` row gates yet, with the reason (`UNGATED_SERVICE_KINDS`): a capability's
	 * forwarders, and the pattern's base-class methods an entity's service has without generating them.
	 */
	ungated: (OperationRef & { reason: string })[];
	entities: AccessEntity[];
}

/** One hop of a tick's provenance: the role itself, a role it includes, a grant set, a context, a base. */
export interface GrantStep {
	kind: 'role' | 'grant_set' | 'context' | 'base';
	name: string;
}

/** One way a role got a permission: its steps, the role first, and the line every printer shows for it. */
export interface GrantChain {
	/** `[role admin, role member, grant_set do_the_work, context work]`. */
	steps: GrantStep[];
	/** `admin ← member ← do_the_work ← context work`: printed as is, never rebuilt from `steps`. */
	label: string;
}

/** One role's grant of one permission, with every way it got it, shortest first. */
export interface Tick {
	role: string;
	permission: string;
	/**
	 * Which of the entity's rows it covers: what `grantedLevels` answers in the running app (`runtime/access/`). Today
	 * always `['tenant']`, every row of the tenant.
	 */
	levels: RowLevel[];
	via: GrantChain[];
}

export interface AccessRole {
	name: string;
	about: string;
	includes: string[];
	/** Whether it is `access.default_role`: what an actor gets when its way in names no role. */
	default: boolean;
	/** The permissions it is granted, in catalog order. */
	permissions: string[];
}

export interface AccessContext {
	name: string;
	/** `contexts.<name>.grant_children_automatically`; false when the config does not name the context. */
	grantChildrenAutomatically: boolean;
	/** Whether `contexts:` in the config names it. */
	declared: boolean;
	entities: string[];
}

/**
 * A problem with the access declarations, by rule (`ISSUE_RULES`, `src/derived/access/issues.ts`):
 *
 * - `reference`: a name that resolves to nothing, or a declaration the rules refuse.
 * - `coverage`: a permission no role is granted and `nobody` does not list ("nothing is open or closed by accident"),
 *   or a project with permissions and no `access:` block.
 * - `unused`: a declaration that reaches nothing: a `contexts:` entry no entity is in.
 */
export interface AccessIssue {
	rule: 'reference' | 'coverage' | 'unused';
	/** What generation does with it: `error` stops `entity new`, `warning` is printed. Its rule's row says which. */
	severity: 'error' | 'warning';
	/** Where: `access.roles.member.grants[1]`, `entity task: permissions[0]`, `contexts.wrok`, or a permission's name. */
	at: string;
	message: string;
}

/** Whether a permission is covered: granted to a role, listed under `nobody`, or neither. */
export type CoverageState = 'granted' | 'nobody' | 'ungranted';

export interface AccessTable {
	/** Whether the config has an `access:` block. Without one there are no roles, so nothing is granted. */
	configured: boolean;
	/** Where roles come from (`access.role_source`): a row of the runtime's `ROLE_SOURCES`. */
	source: RoleSourceName;
	roles: AccessRole[];
	grantSets: { name: string; about: string }[];
	defaultRole?: string;
	/** The permissions marked as granted to no one (`access.nobody`). */
	nobody: string[];
	contexts: AccessContext[];
	/** In role order, then catalog order. */
	ticks: Tick[];
	/** Every permission's coverage, in catalog order. With no `access:` block, every permission is `ungranted`. */
	coverage: { permission: string; state: CoverageState }[];
}

/** The whole derivation: what `codegen project access --json` prints. */
export interface ProjectAccess {
	/** The built-in actions, from `ACTIONS`. */
	actions: { name: string; about: string; writes: boolean }[];
	catalog: PermissionCatalog;
	table: AccessTable;
	issues: AccessIssue[];
	/** What a reader must know before the table (no `access:` block), said by every printer as written here. */
	notices: string[];
}
