/**
 * An entity's shapes over the whole set, from the function its reads are printed from (`deriveEntityShapes`), for the
 * whole-set readers: what a way in describes (`src/derived/api/describe.ts`) and what `public<Entity>` keeps
 * (`src/emitters/relations/emit-public.ts`).
 *
 * CLI-only, like `src/derived/api/project.ts`: not in `package.json` `files`.
 */

import { belongsToOptional, scopeOfEntity } from '../../emitters/relations/scope.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import { partsOf } from '../../schema/parts.js';
import { answerColumns } from '../tables/columns.js';
import type { ColumnFact } from '../tables/types.js';
import { deriveEntityShapes, type EntityShapes } from './index.js';

/** `columnsOf` is the caller's own column list: one it has already. */
export function shapesOverSet(relations: RelationsEmitContext, columnsOf: (definition: EntityDefinition) => readonly ColumnFact[]): (definition: EntityDefinition) => EntityShapes {
	const { definitions, tenancyColumn, tablePrefix } = relations;
	const all = [...definitions.values()];
	const scopes = { definitions: () => all, definitionOf: (name: string) => definitions.get(name), pluralOf: (name: string) => definitions.get(name)?.entity.plural, tenancyColumn, tablePrefix };
	return (definition) => {
		const columns = columnsOf(definition);
		return deriveEntityShapes({
			definition,
			parts: partsOf(definition.entity.name, all),
			lookup: (name) => definitions.get(name) ?? null,
			// The rule the generated shapes are printed with.
			referenceOptional: (_relationship, rel) =>
				belongsToOptional(
					{ fields: definition.fields ?? {} },
					{ ...rel, foreign_key: rel.foreign_key! },
					scopeOfEntity(definition.entity.name, scopes),
					scopeOfEntity(rel.target, scopes),
				),
			columns: columns.map((c) => ({ column: c.name, prop: c.prop })),
			answerColumns: answerColumns(columns),
			pagingColumn: columns.some((c) => c.origin === 'behavior:timestamps' && c.name === 'created_at') ? 'created_at' : null,
		});
	};
}
