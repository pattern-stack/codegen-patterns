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
	/** What the table can't show of it: another permission that does the same, or what it does beside its name. */
	note?: string;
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
	/**
	 * Not asked by the operation itself but by another entity's service it calls: the one that keeps custom fields. `when`:
	 * only then. Absent: the operation asks.
	 */
	askedBy?: { entity: string; when?: string };
	/** Asked because a new draft copies this entity's rows, and more than the operation asks for itself. */
	copies?: string;
}

/** What one generated operation checks. */
export interface OperationRequirement extends OperationRef {
	requires: Requirement[];
}

/** What the table resolution needs to know about an entity, beside its permissions. */
export interface AccessEntity {
	name: string;
	context?: string;
	/** The entity this one is a part of (`part_of`), when it is a part; for a kind whose base is a part, the base, whose owner it follows. */
	owner?: string;
	/** What an operation gated by each built-in action asks for on every call. Only where that isn't the entity's own permission alone. */
	asks?: Partial<Record<string, string[]>>;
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
 * - `coverage`: an entity with a permission no role is granted and `nobody` does not list ("nothing is open or closed
 *   by accident"), or a project with permissions and no `access:` block.
 * - `unnamed_tenant`: the app's events or sync runs don't say whose they are, and an entity's rows belong to a tenant.
 * - `synced_fields`: a sync saves custom fields as the app itself, and the role `system` may not save one.
 * - `tenant_unsaid`: every tenant reads an entity's rows, and it doesn't write `tenant_scoped` to say whether that is meant (TEN-2).
 * - `kind_unasked`: a capability's own method that changes a base's rows, where each row's kind has to be asked for.
 * - `unused`: a declaration that reaches nothing: a `contexts:` entry no entity is in.
 */
export interface AccessIssue {
	rule: 'reference' | 'coverage' | 'unnamed_tenant' | 'kind_unasked' | 'synced_fields' | 'tenant_unsaid' | 'unused';
	/** What generation does with it: `error` stops `entity new`, `warning` is printed. Its rule's row says which. */
	severity: 'error' | 'warning';
	/** Where: `access.roles.member.grants[1]`, `entity task: permissions[0]`, `contexts.wrok`, or an entity's name. */
	at: string;
	message: string;
}

/** A change to a file's text: `lines` go before line `line` (1-based), in place of the `replaces` lines from there. */
export interface AccessEdit {
	line: number;
	replaces: number;
	lines: string[];
}

/** What to add in one place of the config, and the change to the text that does it. */
export interface AccessAddition {
	/** The list: `access.grant_sets.do_the_work.grants`; for a key, the block it goes in. `access` when it is the whole block. */
	under: string;
	/** What to add, each as YAML: an item of the list, or a key with its value. */
	items: string[];
	/** The items are keys: the `system` role, a `multi_tenant` option. */
	keys?: true;
	/** The roles that then have it: the table's own difference with the edit made. Empty where no role gets it. */
	roles: string[];
	/** What is listed as missing and has no line, because one of these brings it: a base's kinds. Absent when it is nothing. */
	covers?: { permissions: string[]; because: string }[];
	/** What a role gets with it besides, that is not listed as missing, and why. No `role` with no place: whoever gets the lines. */
	also?: { role?: string; permissions: string[]; because: string }[];
	/** Why no list is named. Only on lines without a place, and not when `AccessFix.first` says it. */
	why?: string;
	/** The whole block only: the installs whose entities' permissions it puts under `nobody`. */
	but?: string[];
	/** Null where codegen doesn't edit: a parent written on one line (`access: { … }`), an anchor's copy, a line another edit replaces. */
	edit: AccessEdit | null;
}

/**
 * What clears every `coverage` and `unnamed_tenant` problem, as text to paste: one of two ways. What the app's own work
 * lacks (the `system` role, a `multi_tenant` option) is in both. Every edit's line is the file's as it is now, so they are
 * made from the last up.
 */
export interface AccessFix {
	/** The config file, relative to the project. */
	file: string;
	/** Where `access:` names what doesn't exist or contradicts itself. To correct first: until then the lines have no place. */
	first?: string[];
	/** The permissions no role is granted and `nobody` doesn't list, in catalog order. */
	ungranted: string[];
	/** Grant them. What an install brought goes under `nobody` here too. */
	grant: AccessAddition[];
	/** Say that no role has them. Empty with no `access:` block, and when nothing is ungranted. */
	nobody: AccessAddition[];
	/** The commands to run once the config is as either way has it, in order. */
	then: string[];
	/** Both ways as every printer says them: what no role is granted, and the lines to paste. */
	text: string;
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

/** What one `read` shows of entities that have a permission of their own (ADR-049 §3: the check is on the entity asked for). */
export interface AlsoShown {
	/** The permission asked for: `invoice.read`. */
	permission: string;
	/** Each entity it shows, with every way: `the account, as a reference`, `?include=contact`, `listContacts`. */
	shows: { entity: string; ways: string[] }[];
	/** The roles that hold this permission and not those entities' own. */
	beyond: { role: string; entities: string[] }[];
}

/** A role that may write an entity's rows and not read them, and so sees one by writing it: the operation answers with the row. */
export interface ShownByWriting {
	entity: string;
	role: string;
	/** The service's methods it may call that answer with the row: `create`, `update`. */
	by: string[];
	/** What a read of the entity asks for that the role doesn't hold: the owner's `read`, for a part. */
	lacks: string[];
	/** `clerk has no invoice.read, and gets the whole row back from update`: printed as is. */
	label: string;
}

/** A junction between two entities, and what its own service asks for: one of each list (a link has no permission of its own). */
export interface AccessLink {
	name: string;
	ends: string[];
	/** Any read of its links: one of these, each a list of permissions held together (one, but for an end that needs several). */
	read: string[][];
	/** Attaching, detaching and marking one as primary. */
	write: string[][];
}

/** What can be called and has no permission, because it is not an operation of an entity, and what decides instead. */
export interface OutsideActions {
	operations: string[];
	/** Who may, in plain words. */
	decides: string;
}

/** The whole derivation: what `codegen project access --json` prints. */
/** The tenant (TEN-2): the entity whose rows are each their own tenant's, or `null` when the tenant is outside the app. */
export interface AccessTenant {
	entity: string | null;
	/** The key that says so (`task.relationships.household`), or why it is outside, in words. */
	because: string;
}

export interface ProjectAccess {
	tenant: AccessTenant;
	/** The built-in actions, from `ACTIONS`. */
	actions: { name: string; about: string; writes: boolean }[];
	catalog: PermissionCatalog;
	table: AccessTable;
	/** The links, whose services ask for either end's permission, by name. */
	links: AccessLink[];
	/** What a read shows besides its own entity, in catalog order. */
	alsoShown: AlsoShown[];
	/** The roles that see a row by writing it, by entity, then in role order. */
	shownByWriting: ShownByWriting[];
	/**
	 * The live feeds, each with what opens it, as a link's `read` is said. No service runs for one, so the feed asks for what the
	 * service would, and for every row of the tenant.
	 */
	feeds: { id: string; read: string[][] }[];
	/** What the project's subsystems and ways in add that has no permission. */
	outside: OutsideActions[];
	issues: AccessIssue[];
	/** How to clear the entities' `coverage` problems. From the config's own text, so only the CLI's loader has it. */
	fix?: AccessFix;
	/** What a reader must know before the table (no `access:` block), said by every printer as written here. */
	notices: string[];
}
