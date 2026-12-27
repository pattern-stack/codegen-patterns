/**
 * The columns a declared search may look in (HIDDEN-1). A caller who can search by a value finds it out, so a search a caller can
 * reach looks only in columns an answer holds: `outputColumns`, which the output schema and every answer are printed from. The
 * same holds of a sort, which the service refuses by that list when it is asked for.
 *
 * Whether a caller can reach it is the derivation's: the search has a route, or a command (`deriveEntityApiSurface`), and the
 * project generates it. A `by:` query has neither, so it may name any column.
 *
 * A name the table does not have is refused whoever may search: the generated code would read a column that isn't there. So is a
 * column of a kind its key can't take (`KEYS`): that code would not compile, or fail on every call. An entity has one search.
 *
 * Not in `package.json` `files`: CLI-only, like `encrypted.ts`.
 */

import { camelCase } from '../../config/file-naming.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { matchPairsOf } from '../../schema/inheritance.js';
import { holdsKey } from '../../schema/relationship-kinds.js';
import { nearestName } from '../../utils/edit-distance.js';
import { outputColumns, whyHidden } from '../tables/columns.js';
import { entityTableColumns, relationshipsOf } from '../tables/entity.js';
import type { ColumnFact } from '../tables/types.js';
import { encryptedOf } from './encrypted.js';
import { deriveEntityApiSurface } from './entity.js';
import { exposure } from './exposure.js';
import { projectEntityApiInputs } from './project.js';

export interface SearchInput {
	readonly relations: RelationsEmitContext;
	/** What the project generates: its ways in (`projectWaysIn`), and whether an entity gets commands. */
	readonly ways: readonly WayIn[];
	readonly commands: boolean;
}

export interface SearchIssue {
	readonly entity: string;
	readonly message: string;
	/** What to do instead, one way each. */
	readonly instead: readonly string[];
}

/** What each key of a search does with a column, which columns it can take, and how to name one it can. */
const KEYS = {
	filters: {
		does: 'filters by',
		// The kinds `FILTER_KINDS` (`entity-locals.js`) has a row for.
		takes: (c: ColumnFact) => c.kind !== 'json' && !c.isArray,
		refuses: 'which holds JSON or a list, and a filter compares one value.',
		pick: 'filter by',
		kind: 'column',
	},
	search: {
		does: 'looks for text in',
		takes: (c: ColumnFact) => c.kind === 'string' && !c.isArray,
		refuses: 'which is not a text column.',
		pick: 'look in',
		kind: 'text column',
	},
} as const;

/** The parent's column a `match:` keeps a copy of, or null when the column is no copy. */
function copiedFrom(definition: EntityDefinition, column: string): { readonly parent: string; readonly column: string } | null {
	for (const rel of Object.values(relationshipsOf(definition)).filter((r) => holdsKey(r))) {
		const pair = matchPairsOf(rel).find(([local]) => local === column);
		if (pair) return { parent: rel.target, column: pair[1] };
	}
	return null;
}

export function searchIssues({ relations, ways, commands }: SearchInput): SearchIssue[] {
	const { definitions, tenancyColumn } = relations;
	const columnsOf = (definition: EntityDefinition) =>
		entityTableColumns({ definition, definitionOf: (of) => definitions.get(of)!, tenancyColumn, behaviorsTimezone: true });
	/** Whether a caller can read a column of another entity: it has a way in, and its answer holds the column. */
	const readable = (entity: string, column: string) => {
		const definition = definitions.get(entity)!;
		return ways.some((way) => exposure(definition, way).exposed) && outputColumns(columnsOf(definition)).some((c) => c.name === column);
	};
	return projectEntityApiInputs(relations).flatMap((input): SearchIssue[] => {
		const { name } = input.definition.entity;
		const definition = definitions.get(name)!;
		const queries = definition.queries ?? [];
		const [at, ...more] = queries.flatMap((query, i) => ('name' in query && query.name === 'search' ? [i] : []));
		const search = at === undefined ? undefined : queries[at];
		if (search === undefined || !('filters' in search)) return [];
		// Every reader takes the first one, so another would be dropped without a word.
		const extra = more.map((i): SearchIssue => ({
			entity: name,
			message: `'${name}': 'queries[${i}]' is a second search, and an entity has one.`,
			instead: [`put its filters in the first, 'queries[${at}]': a caller sends the ones it needs`, "or, if only your own code asks, make it a 'by:' query"],
		}));

		const surface = deriveEntityApiSurface(input);
		const useCase = surface.useCases.find((u) => u.kind === 'search')?.className;
		const command = commands && surface.commands.some((c) => c.kind === 'search');
		const reached = command || (ways.includes('rest') && surface.http.routes.some((r) => r.useCase === useCase));

		const columns = columnsOf(definition);
		const shown = outputColumns(columns);
		// What a search here may name: any column, where only the app's own code can ask.
		const open = reached ? shown : columns;
		// Never offered: an encrypted column is out of every caller's reach, and what it stores can't be searched.
		const encrypted = new Set(encryptedOf(columns));
		const route = `write a route of your own over the ${name} service, which says who may ask`;
		// This one line closes every way to a search, on every target (`GATES`, `exposure.ts`).
		const own = "or, if only your own code searches, set 'generate: { commands: false }' at the top level";

		const named = [
			...search.filters.map((column) => ({ column, key: 'filters' as const })),
			...(search.search === undefined ? [] : [{ column: search.search, key: 'search' as const }]),
		];
		const wrong = named.flatMap(({ column, key }): SearchIssue[] => {
			const { does, takes, refuses, pick, kind } = KEYS[key];
			const says = `'${name}': its search ${does} '${column}' ('queries[${at}].${key}')`;
			const names = open.filter((c) => takes(c) && !encrypted.has(c.name)).map((c) => c.name);
			const one = `${kind}${reached ? ' an answer holds' : ''}`;
			const choose = names.length > 0 ? `${pick} a ${one}: ${names.join(', ')}` : `leave '${key}:' out, '${name}' has no ${one}`;
			const found = columns.find((c) => c.prop === camelCase(column));
			if (found === undefined) {
				const near = nearestName(column, names);
				return [{ entity: name, message: `${says}, and '${name}' has no such column.${near ? ` Did you mean '${near}'?` : ''}`, instead: near ? [] : [choose] }];
			}
			const why = reached && !shown.includes(found) ? whyHidden(columns, found.prop) : null;
			if (why === null) return takes(found) ? [] : [{ entity: name, message: `${says}, ${refuses}`, instead: [choose] }];
			const copy = copiedFrom(definition, found.name);
			return [
				{
					entity: name,
					message: `${says}, which no answer of '${name}' holds: ${why}. Whoever can search by a value finds it out. What to do instead:`,
					instead: [
						...(copy !== null && readable(copy.parent, copy.column)
							? [`read it on the parent, as '${copy.column}' of '${copy.parent}'`, `to find rows by it, ${route}`]
							: [choose, `or ${route}`]),
						own,
					],
				},
			];
		});
		return [...wrong, ...extra];
	});
}
