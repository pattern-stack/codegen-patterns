/**
 * A misspelt column in a `checks:` rule, as a warning. The templates refuse a rule that names no column, and an unknown
 * word with an underscore (`predicate.ts`); a plain word beside a right column could be SQL's own, so it is said, never
 * refused, and only when a column is one or two letters away. The database would refuse it, far from the YAML.
 */
import type { AnalysisIssue } from '../analyzer/types.js';
import { sqlTableName } from '../config/table-naming.js';
import { entityTableColumns } from '../derived/tables/entity.js';
import type { LoadResult } from '../utils/yaml-loader.js';
import { levenshtein } from '../utils/edit-distance.js';

/** SQL's own words that a check can hold bare. A type after `::` or `AS`, a function and a typed literal are told by place. */
const SQL_WORDS = new Set(
	('all and any array as asymmetric at between both by case cast century collate day decade distinct document dow doy else end epoch escape ' +
		'exists false for from hour ilike in is isnull isodow isoyear json julian keys leading like local microseconds millennium milliseconds ' +
		'minute month none normalized not notnull null object or overlaps placing precision quarter row scalar second similar some symmetric then ' +
		'time timezone to trailing true unknown user using varying week when with without year zone').split(' '),
);
/** Text in quotes; or a word, but for one after `.`, `::`, `AS` or `extract(`, or before `(`, `.` or `'`. */
const QUOTED_OR_WORD = /'(?:[^']|'')*'|"(?:[^"]|"")*"|(?<![\w.]|::\s*|\bas\s+|\bextract\s*\(\s*)([a-z_]\w*)\b(?!\s*[(.'])/gi;

/** `loaded` is the project's whole set, already accepted: a base or a target that is missing was refused before this. */
export function validateCheckWords(
	loaded: readonly LoadResult[],
	project: { tenancyColumn: string; behaviorsTimezone: boolean; tablePrefix: string },
): AnalysisIssue[] {
	const definitions = new Map(loaded.map((l) => [l.definition.entity.name, l.definition]));
	return loaded.flatMap(({ definition, filePath }) => {
		if (!definition.checks?.length) return [];
		const columns = entityTableColumns({ definition, definitionOf: (name) => definitions.get(name)!, ...project }).map((c) => c.name);
		return definition.checks.flatMap(({ name, sql }) =>
			[...sql.matchAll(QUOTED_OR_WORD)].flatMap(([, word]) => {
				if (word === undefined || SQL_WORDS.has(word.toLowerCase()) || columns.includes(word.toLowerCase())) return [];
				const near = columns.find((c) => levenshtein(word.toLowerCase(), c) <= Math.min(2, word.length - 2));
				if (near === undefined) return [];
				const message = `check '${name}': '${word}' is no column of '${sqlTableName(definition.entity, project.tablePrefix)}'. Did you mean '${near}'?`;
				return [{ severity: 'warning' as const, type: 'check_unknown_word', entity: definition.entity.name, path: filePath, message }];
			}),
		);
	});
}
