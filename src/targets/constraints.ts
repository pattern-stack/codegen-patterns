/**
 * Constraint renderers, keyed by the project's `(database, orm)` pair (TGT-1, ADR-047): constraint facts
 * (`src/derived/constraints/`) → that pair's text. Bound per pair in `./renderers.ts`; each lives at
 * `src/targets/<orm>/<database>/constraints.ts`.
 *
 * The interface is what `drizzle/postgres` needs and the templates print, grown one constraint kind at a time as its
 * text moves behind the target. It is not generalised until a second renderer exists (ADR-047 decision 8).
 *
 * Hygen-safe: reached from `entity-locals.js` and the junction prompt.
 */

import type { ChoiceCheck, ChoiceColumn } from '../derived/constraints/choices.js';
import type { PredicateSegment } from '../derived/constraints/predicate.js';
import type {
	CheckFact,
	ColumnReferenceFact,
	ConstraintFact,
	ForeignKeyFact,
	IndexFact,
	RangeFact,
	UniqueFact,
} from '../derived/constraints/types.js';
import type { TargetConfig } from '../schema/codegen-config.schema.js';
import type { TargetPair } from './pairs.js';
import { renderersFor } from './renderers.js';

/** A pair's constraint renderer; generic over the pair's key, as `ColumnRenderer` is. */
export interface ConstraintRenderer<P extends string = TargetPair> {
	readonly pair: P;
	/**
	 * A tokenized predicate as the body of the pair's raw-SQL expression, its column references written against the
	 * table callback's parameter (`tableParam`, required).
	 */
	predicate(segments: readonly PredicateSegment[], tableParam: string): string;
	/**
	 * The suffix a column's builder chain gains to reference another table's column: a field `foreign_key:`, a
	 * `belongs_to`, a junction endpoint.
	 */
	columnReference(reference: ColumnReferenceFact): string;
	/** A plain index, as an entry of the table's extra-config callback over `tableParam`. */
	index(index: IndexFact, tableParam: string): string;
	/** A uniqueness rule, with the builder it calls and the pair's note on it (`null` when there is nothing to say). */
	unique(unique: UniqueFact, tableParam: string): RenderedConstraint;
	/** A composite foreign key, as an entry of the extra-config callback. */
	foreignKey(foreignKey: ForeignKeyFact, tableParam: string): string;
	/** A CHECK, as an entry of the extra-config callback. */
	check(check: CheckFact, tableParam: string): string;
	/** A numeric field's range, as a CHECK over the column as this database has to compare it. */
	range(range: RangeFact, tableParam: string): string;
	/**
	 * The CHECKs the table declares for what its column types don't hold, named for `table`. A caller writes each with
	 * `check`. None where the pair's table renderer adds its own.
	 */
	columnChecks(table: string, columns: readonly ChoiceColumn[], maxBytes: number | null): readonly ChoiceCheck[];
}

/** One extra-config entry as the pair writes it. */
export interface RenderedConstraint {
	readonly expr: string;
	/** The builder the entry calls — also the key of its import. */
	readonly builder: string;
	readonly comment: string | null;
}

/** The renderer's methods that each write one constraint; the rest (`pair`, `predicate`, `columnChecks`) write none. */
type ConstraintMethod = Exclude<keyof ConstraintRenderer, 'pair' | 'predicate' | 'columnChecks'>;

/** Which kind of fact each method writes. Typed over the methods, so a new one without a row doesn't compile. */
const FACT_KIND_OF: Readonly<Record<ConstraintMethod, ConstraintFact['kind']>> = {
	columnReference: 'reference',
	index: 'index',
	unique: 'unique',
	foreignKey: 'foreignKey',
	check: 'check',
	range: 'range',
};

/**
 * `renderer`, recording each fact it renders into `recorded` (TGT-2a): a table's constraint facts are then by
 * construction exactly the constraints it renders, which is what the SQLite DDL reads.
 */
export function recordingConstraints(renderer: ConstraintRenderer, recorded: ConstraintFact[]): ConstraintRenderer {
	const recording: Record<string, unknown> = { ...renderer };
	for (const [method, kind] of Object.entries(FACT_KIND_OF) as [ConstraintMethod, ConstraintFact['kind']][]) {
		const render = renderer[method] as (fact: unknown, ...rest: unknown[]) => unknown;
		recording[method] = (fact: ConstraintFact['fact'], ...rest: unknown[]) => {
			recorded.push({ kind, fact } as ConstraintFact);
			return render(fact, ...rest);
		};
	}
	return recording as unknown as ConstraintRenderer;
}

/** The end of a switch over a table's constraint facts: a kind with no case fails to compile here, and throws. */
export function unknownConstraint(fact: never, reader: string): never {
	throw new Error(`${reader}: no rendering for the constraint fact ${JSON.stringify(fact)}.`);
}

/** The constraint renderer for the project's resolved `target` (`renderersFor`: required; an unsupported pair refused). */
export function constraintRendererFor(target: TargetConfig | undefined, caller: string): ConstraintRenderer {
	return renderersFor(target, caller).constraints;
}
