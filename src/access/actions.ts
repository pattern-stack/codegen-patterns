/**
 * `ACTIONS` — the built-in actions a permission can name (ADR-049 §4, ACCESS-1, `docs/specs/ACCESS-1.md`).
 *
 * A permission is `<entity>.<action>`. Each row says what the action means, whether it reads or writes, which
 * generated operations it gates (by their derived kind, `src/derived/api/types.ts`), and what a part's operation
 * gated by it checks on the part's owner. A command's effect comes from the row that gates its use case, so a
 * command's effect and its permission have one source.
 *
 * Every generated operation kind is either gated by a row or named in `UNGATED_SERVICE_KINDS` with the reason; a
 * kind in neither does not compile (`_everyServiceKindIsPlaced`, `_everyUseCaseKindIsGated`).
 *
 * Hygen-safe: type imports only. `src/derived/api/entity.ts` reads it, so it ships in the package's `files`.
 */

import type { Effect } from '@pattern-stack/wiring/commands';
import type { ServiceMethod, UseCase } from '../derived/api/types.js';

type ServiceKind = ServiceMethod['kind'];
type UseCaseKind = UseCase['kind'];

export interface ActionRow {
	/** What the action means, in plain words. Printed in `ACCESS.md` and by `codegen project access`. */
	about: string;
	/** Whether it changes anything. `generate: { writes: false }` removes the operations a writing action gates. */
	writes: boolean;
	/** The effect of a command this action gates (H-1): whether running it twice is safe. */
	effect: Effect;
	/**
	 * Whether it removes or overwrites something that can't be had back: what an MCP client is told, so it asks its user first
	 * (MCP-1). The same word as a hand-written command's own `destructive` (`@pattern-stack/wiring/commands`). Not read from the effect:
	 * creating and deleting are both side effects, and an update that is safe to repeat still overwrites.
	 */
	destructive: boolean;
	/**
	 * What a part's operation gated by this action checks on the part's owner (ADR-049 §4, "Children"): reading a
	 * part is reading its owner; adding, changing or removing a part is changing its owner.
	 */
	onOwner: 'read' | 'update';
	/**
	 * The part's operations among `gates.service` that are part of creating or changing the owner itself, so they ask on
	 * the owner for this same action, not for `onOwner`'s: a row saved in its owner's own create asks what that create
	 * asks (PART-4). A part that declares the action itself asks for its own as well. Every kind here is also in `gates`.
	 */
	asOwner: readonly ServiceKind[];
	/** The generated operations this action gates, by derived kind. */
	gates: { useCases: readonly UseCaseKind[]; service: readonly ServiceKind[] };
	/**
	 * The base's operations among `gates` that reach a kind's row (ADR-049 §4, "Children"): a delete or update of a base
	 * row is a delete or update of its kind's row, and `findKindById` / `listKind` / `findAllKinds` / `countKind` read
	 * the kinds' rows. When the base does not grant its kinds automatically, such an operation also checks the row
	 * kind's permission for this action, against the row's discriminator. Every kind here is also in `gates` (a test
	 * holds it).
	 */
	onKindRows: { useCases: readonly UseCaseKind[]; service: readonly ServiceKind[] };
}

export const ACTIONS = {
	read: {
		about: 'See it.',
		writes: false,
		effect: 'read',
		destructive: false,
		onOwner: 'read',
		asOwner: [],
		gates: {
			useCases: ['find_by_id', 'list', 'find_by_id_with_fields', 'list_with_fields', 'custom_fields', 'query', 'search'],
			service: [
				'read',
				'get',
				'page',
				'search',
				'finder',
				'junction_list',
				'eav_read',
				'custom_fields',
				'with_base',
				'list_flat',
				'count_flat',
				'all_kinds',
				'kind_by_id',
				'list_kind',
				'count_kind',
				'orphans',
			],
		},
		// A base's own reads (`findById`, `list`, `findOrphans`, and its API reads `get` / `page`, which read its own shape)
		// return its own columns only; these return the kind's row.
		onKindRows: { useCases: [], service: ['all_kinds', 'kind_by_id', 'list_kind', 'count_kind'] },
	},
	create: {
		about: 'Add one.',
		writes: true,
		effect: 'side-effect',
		destructive: false,
		onOwner: 'update',
		// An upsert may add a row or change one, so it is gated by both `create` and `update` and needs both. One of rows that
		// are only ever added changes none (`upsert_add`), so it needs this alone.
		asOwner: ['create_with_owner', 'create_with_owner_ask'],
		gates: { useCases: ['create'], service: ['create', 'create_with_owner', 'create_with_owner_ask', 'upsert_own', 'upsert_add', 'upsert_through_base', 'eav_write', 'eav_ask'] },
		// A base creates only its base-only kinds (a kind with a child is created through the child), so no kind's row.
		onKindRows: { useCases: [], service: [] },
	},
	update: {
		about: 'Change one.',
		writes: true,
		effect: 'idempotent',
		destructive: true,
		onOwner: 'update',
		asOwner: [],
		// A junction's fan-out onto a parent changes the parent's links (a junction is not an entity, so it has no
		// permissions of its own).
		gates: {
			useCases: ['update'],
			service: [
				'update',
				'upsert_own',
				'upsert_through_base',
				'eav_write',
				'eav_ask',
				'junction_attach',
				'junction_detach',
				'junction_set_primary',
				// A version's operations move it through its states, or copy it into a new draft of the same owner. A version
				// is a part, so by `onOwner` each checks the owner's `update`, unless the version names `update` itself.
				'version_operation',
			],
		},
		// An update of a base row changes a kind's row when the row is of that kind. The base's own upsert can't reach one: its
		// repository refuses a kind that has a table, and a key another kind holds.
		onKindRows: { useCases: ['update'], service: ['update'] },
	},
	delete: {
		about: 'Remove one.',
		writes: true,
		effect: 'side-effect',
		destructive: true,
		onOwner: 'update',
		asOwner: [],
		gates: { useCases: ['delete'], service: ['delete'] },
		// Deleting a base row deletes its kind's row with it (the child's key cascades).
		onKindRows: { useCases: ['delete'], service: ['delete'] },
	},
} as const satisfies Record<string, ActionRow>;

export type ActionName = keyof typeof ACTIONS;

/** The built-in action names, in the table's order (the order every printed table lists them in). */
export const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];

/**
 * The service method kinds no row gates, each with the reason. Present and sole: a test holds that no kind is both
 * here and in a row, and `tsc` that every kind is in one of the two.
 */
export const UNGATED_SERVICE_KINDS = {
	inherited:
		"a method of the app's own service base: codegen can't see whether it asks. Start it with this.requireRead(), or with " +
		"this.access.require('<permission>')",
} as const satisfies Partial<Record<ServiceKind, string>>;

/**
 * The kinds whose methods each name their own action: a capability says it for each method it forwards (ACCESS-2c-1). (An
 * `inherited` one names `read` when it is the library's, and none when it is an app's own.)
 */
export const KINDS_NAMING_THEIR_ACTION = ['capability_forwarder'] as const satisfies readonly ServiceKind[];

type GatedServiceKind = (typeof ACTIONS)[ActionName]['gates']['service'][number];
type GatedUseCaseKind = (typeof ACTIONS)[ActionName]['gates']['useCases'][number];
type Unplaced<All, Placed> = [Exclude<All, Placed>] extends [never] ? true : { unplaced: Exclude<All, Placed> };

/** `tsc` refuses a service method kind that is neither gated by a row nor named as ungated. */
export const _everyServiceKindIsPlaced: Unplaced<ServiceKind, GatedServiceKind | (typeof KINDS_NAMING_THEIR_ACTION)[number] | keyof typeof UNGATED_SERVICE_KINDS> = true;
/** `tsc` refuses a use case kind no row gates: every use case is something a surface calls. */
export const _everyUseCaseKindIsGated: Unplaced<UseCaseKind, GatedUseCaseKind> = true;

const rows = Object.entries(ACTIONS) as [ActionName, ActionRow][];

/** The actions that gate a service method: its own when it names one, else its kind's (none for an ungated kind, two for an upsert). */
export function actionsGatingService(method: Pick<ServiceMethod, 'kind' | 'action'>): ActionName[] {
	if (method.action !== undefined) return [method.action];
	return rows.filter(([, row]) => row.gates.service.includes(method.kind)).map(([name]) => name);
}

/**
 * The one action that gates a use case kind, and so a command of that kind. A use case has one effect, so exactly one
 * row lists its kind; a kind in none or in two is refused here by name (a test holds the table to it).
 */
export function actionGatingUseCase(kind: UseCaseKind): ActionName {
	const gating = rows.filter(([, row]) => row.gates.useCases.includes(kind)).map(([name]) => name);
	if (gating.length !== 1) {
		throw new Error(
			`[codegen] ACTIONS: use case kind '${kind}' is gated by ${gating.length === 0 ? 'no row' : gating.join(' and ')}; exactly one row gates a use case`,
		);
	}
	return gating[0]!;
}

/** Whether a part's service method of this kind asks on its owner for the gating action itself (`asOwner`). */
export function asksAsItsOwner(action: ActionName, kind: ServiceKind): boolean {
	return (ACTIONS[action].asOwner as readonly ServiceKind[]).includes(kind);
}

/** The actions under which a base's operation of this kind reaches a kind's row (`onKindRows`). */
export function actionsReachingKindRows(op: { layer: 'service'; kind: ServiceKind } | { layer: 'use_case'; kind: UseCaseKind }): ActionName[] {
	return rows
		.filter(([, row]) =>
			op.layer === 'service' ? row.onKindRows.service.includes(op.kind) : row.onKindRows.useCases.includes(op.kind),
		)
		.map(([name]) => name);
}

/** Whether a name is a built-in action. */
export function isBuiltInAction(name: string): name is ActionName {
	return Object.hasOwn(ACTIONS, name);
}
