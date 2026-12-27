/**
 * A key SQLite writes its own way (KEY-1). `ON DELETE SET NULL` on a foreign key over several columns empties them all, and
 * SQLite has no `SET NULL (order_id)` to name one. So such a key is two here: the reference's own, which empties it, and the
 * composite one, which still holds the other columns and says NO ACTION. SQLite takes the pair in either order.
 * Database-level: the drizzle/sqlite table and the DDL both read a table's constraints through this.
 *
 * Hygen-safe: its one import is a type.
 */

import type { ConstraintFact } from '../../derived/constraints/types.js';

export function sqliteConstraints(constraints: readonly ConstraintFact[]): ConstraintFact[] {
	return constraints.flatMap((c): ConstraintFact[] => {
		if (c.kind !== 'foreignKey' || c.fact.clears === null) return [c];
		const { fact } = c;
		return [
			...fact.clears!.map((column): ConstraintFact => {
				const at = fact.columns.indexOf(column);
				return {
					kind: 'reference',
					fact: {
						column,
						targetExport: fact.targetExport,
						targetTable: fact.targetTable,
						targetColumn: fact.targetColumns[at]!,
						targetProp: fact.targetProps[at]!,
						onDelete: fact.onDelete,
					},
				};
			}),
			{ kind: 'foreignKey', fact: { ...fact, onDelete: 'no action', clears: null } },
		];
	});
}
