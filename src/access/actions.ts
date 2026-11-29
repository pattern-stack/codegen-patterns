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
	 * What a part's operation gated by this action checks on the part's owner (ADR-049 §4, "Children"): reading a
	 * part is reading its owner; adding, changing or removing a part is changing its owner.
	 */
	onOwner: 'read' | 'update';
	/** The generated operations this action gates, by derived kind. */
	gates: { useCases: readonly UseCaseKind[]; service: readonly ServiceKind[] };
}

export const ACTIONS = {
	read: {
		about: 'See it.',
		writes: false,
		effect: 'read',
		onOwner: 'read',
		gates: {
			useCases: ['find_by_id', 'list', 'find_by_id_with_fields', 'list_with_fields', 'query', 'search'],
			service: [
				'read',
				'finder',
				'relation_one',
				'relation_many',
				'junction_list',
				'eav_read',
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
	},
	create: {
		about: 'Add one.',
		writes: true,
		effect: 'side-effect',
		onOwner: 'update',
		// An upsert may add a row or change one, so it is gated by both `create` and `update` and needs both.
		gates: { useCases: ['create'], service: ['pair_create', 'upsert_own', 'upsert_through_base', 'eav_write'] },
	},
	update: {
		about: 'Change one.',
		writes: true,
		effect: 'idempotent',
		onOwner: 'update',
		// A junction's fan-out onto a parent changes the parent's links (a junction is not an entity, so it has no
		// permissions of its own).
		gates: {
			useCases: ['update'],
			service: [
				'pair_update',
				'upsert_own',
				'upsert_through_base',
				'eav_write',
				'junction_attach',
				'junction_detach',
				'junction_set_primary',
			],
		},
	},
	delete: {
		about: 'Remove one.',
		writes: true,
		effect: 'side-effect',
		onOwner: 'update',
		gates: { useCases: ['delete'], service: ['pair_delete'] },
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
		"a pattern's base-class method, listed by name only: the base class checks its own methods when the check " +
		'lands (ACCESS-2), so codegen prints nothing for it',
	capability_forwarder:
		'a capability declares its forwarders by name, with no read-or-write: its definition gains an action per ' +
		'forwarder when the check is printed (ACCESS-2)',
} as const satisfies Partial<Record<ServiceKind, string>>;

type GatedServiceKind = (typeof ACTIONS)[ActionName]['gates']['service'][number];
type GatedUseCaseKind = (typeof ACTIONS)[ActionName]['gates']['useCases'][number];
type Unplaced<All, Placed> = [Exclude<All, Placed>] extends [never] ? true : { unplaced: Exclude<All, Placed> };

/** `tsc` refuses a service method kind that is neither gated by a row nor named as ungated. */
export const _everyServiceKindIsPlaced: Unplaced<ServiceKind, GatedServiceKind | keyof typeof UNGATED_SERVICE_KINDS> = true;
/** `tsc` refuses a use case kind no row gates: every use case is something a surface calls. */
export const _everyUseCaseKindIsGated: Unplaced<UseCaseKind, GatedUseCaseKind> = true;

const rows = Object.entries(ACTIONS) as [ActionName, ActionRow][];

/** The actions that gate a service method kind: none for an ungated kind, two for an upsert. */
export function actionsGatingService(kind: ServiceKind): ActionName[] {
	return rows.filter(([, row]) => row.gates.service.includes(kind)).map(([name]) => name);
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

/** Whether a name is a built-in action. */
export function isBuiltInAction(name: string): name is ActionName {
	return Object.hasOwn(ACTIONS, name);
}
