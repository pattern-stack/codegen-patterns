/**
 * The derived access model (ADR-049 §4, ACCESS-1): the permission catalog and the resolved role × permission table,
 * each entry with the declaration that caused it (ADR-046).
 *
 * Types only: zero runtime imports, so Studio's contract (`src/studio/shared/api.ts`) can re-export them.
 *
 * Left room for, not built (ADR-049): a grant limited to the actor's own rows (`GrantScope` has one value), a role
 * source other than the config file (`AccessTable.source`), sharing one record, and field-level permissions.
 */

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
	/** The generated operations that check it, its own entity's and its parts'. Empty for a declared action. */
	gates: OperationRef[];
}

/** What one generated operation checks. `through` names the part → owner path when the permission is an owner's. */
export interface OperationRequirement extends OperationRef {
	requires: string[];
	through?: string[];
}

/** What the table resolution needs to know about an entity, beside its permissions. */
export interface AccessEntity {
	name: string;
	context?: string;
	/** The entity this one is a part of (`part_of`), when it is a part. */
	owner?: string;
	/** A family child's base (`inherits:`). */
	base?: string;
	/** A base's kinds that have their own entity. */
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
	/** Generated (emitted) service methods no `ACTIONS` row gates yet, with the reason (`UNGATED_SERVICE_KINDS`). */
	ungated: (OperationRef & { reason: string })[];
	entities: AccessEntity[];
}

/** How far a grant reaches. One value today; `own` (the actor's own rows) is the room ADR-049 leaves. */
export type GrantScope = 'all';

/** One hop of a tick's provenance: the role itself, a role it includes, a grant set, a context, a base. */
export interface GrantStep {
	kind: 'role' | 'grant_set' | 'context' | 'base';
	name: string;
}

/** One role's grant of one permission, with every way it got it. Each chain starts at the role. */
export interface Tick {
	role: string;
	permission: string;
	scope: GrantScope;
	/** `[role admin, role member, grant_set do_the_work, context work]`: admin ← member ← do_the_work ← context work. */
	via: GrantStep[][];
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
 * A problem with the access declarations. `reference`: a name that resolves to nothing, or a declaration the rules
 * refuse. `coverage`: a permission no role is granted and `nobody` does not list ("nothing is open or closed by
 * accident").
 */
export interface AccessIssue {
	rule: 'reference' | 'coverage';
	/** Where: `access.roles.member.grants[1]`, `task.yaml: permissions[0]`. */
	at: string;
	message: string;
}

export interface AccessTable {
	/** Whether the config has an `access:` block. Without one there are no roles and coverage is not checked. */
	configured: boolean;
	/** Where roles come from. One source today (the config file); `database` is the room ADR-049 leaves. */
	source: 'config';
	roles: AccessRole[];
	grantSets: { name: string; about: string }[];
	defaultRole?: string;
	/** The permissions marked as granted to no one (`access.nobody`). */
	nobody: string[];
	contexts: AccessContext[];
	/** In role order, then catalog order. */
	ticks: Tick[];
}

/** The whole derivation: what `codegen project access --json` prints. */
export interface ProjectAccess {
	/** The built-in actions, from `ACTIONS`. */
	actions: { name: string; about: string; writes: boolean }[];
	catalog: PermissionCatalog;
	table: AccessTable;
	issues: AccessIssue[];
}
