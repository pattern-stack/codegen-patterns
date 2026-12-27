/**
 * The operations on a version (`version_of`, VERSION-1), one row each: what the generated repository and service offer
 * by it, and what the service announces. The derivation (`entity.ts`) lists them, the templates print from these rows,
 * and neither names one of its own.
 *
 * What an operation does, the state it starts from and the refusals it makes are the runtime's
 * (`runtime/base-classes/versions.ts`, `VersionOperations`), under the same names.
 *
 * Hygen-safe: it imports nothing.
 */

export interface VersionOperationRow {
	readonly name: string;
	/** One sentence for the generated method. */
	readonly about: string;
	/** `swap`: the version that went live and the one it replaced. `one`: the row. */
	readonly returns: 'one' | 'swap';
	/** The lifecycle event the service announces for each version that changed; `null` when nothing did. */
	readonly announces: 'created' | 'updated' | null;
	/** The caller's transaction is part of the meaning, not a convenience. */
	readonly txRequired: boolean;
	/** It adds a copy of the version and of every part under it, so it asks for the own `create` of each too (ACCESS-2c-2). */
	readonly copiesParts?: true;
}

export const VERSION_OPERATIONS: readonly VersionOperationRow[] = [
	{
		name: 'draftFrom',
		about: 'A new draft of the same owner, with a copy of everything under this version, which must be frozen.',
		returns: 'one',
		announces: 'created',
		txRequired: false,
		copiesParts: true,
	},
	{
		name: 'freeze',
		about: 'Number a draft and stop it changing. It then waits: it is in force only once it goes live.',
		returns: 'one',
		announces: 'updated',
		txRequired: false,
	},
	{
		name: 'goLive',
		about: 'Put a waiting version in force and end the one that was, at one instant.',
		returns: 'swap',
		announces: 'updated',
		txRequired: false,
	},
	{
		name: 'publish',
		about: 'Freeze a draft and put it in force, in one transaction. A waiting version goes live.',
		returns: 'swap',
		announces: 'updated',
		txRequired: false,
	},
	{
		name: 'withdraw',
		about: 'Turn a waiting version back into a draft. It was never in force, and gives its number back.',
		returns: 'one',
		announces: 'updated',
		txRequired: false,
	},
	{
		name: 'retire',
		about: 'End the live version with nothing after it.',
		returns: 'one',
		announces: 'updated',
		txRequired: false,
	},
	{
		name: 'lockDraft',
		about:
			"Hold a draft still for a whole save. Call it first in a transaction that writes the draft's parts and then changes the version itself.",
		returns: 'one',
		announces: null,
		txRequired: true,
	},
];

/** The row for an operation the derivation listed; a name with no row is a bug, and named. */
export function versionOperation(name: string): VersionOperationRow {
	const row = VERSION_OPERATIONS.find((o) => o.name === name);
	if (!row) throw new Error(`version operation '${name}' has no row (${VERSION_OPERATIONS.map((o) => o.name).join(', ')}).`);
	return row;
}
