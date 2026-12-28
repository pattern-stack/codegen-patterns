/**
 * A literal compared with an `enum` column must be one of its choices (ENUM-1). The column is text, so the database takes
 * a rule that names a choice that isn't there, and the rule then guards nothing: a partial unique that still says `sent`
 * after `sent` is gone covers no row.
 *
 * It reads the plain comparisons: `=`, `<>`, `IN`, `IS DISTINCT FROM`, their mirror `'x' = status`, and `ARRAY[…]`. Beside an
 * array of choices a bare literal is an array (`labels <> '{}'`), so only what stands in `ARRAY[…]`, or beside `ANY(…)` /
 * `ALL(…)`, is a choice there. A column wrapped in a function or a `CASE` is not read, and nothing that might
 * be right is refused.
 *
 * Hygen-safe: reached from `entity-locals.js`; its imports are types.
 */

import type { ColumnFact } from '../tables/types.js';
import type { PredicateSegment } from './predicate.js';

type Token = { readonly column: string } | { readonly literal: string } | { readonly symbol: string };

const LEXEME = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[A-Za-z_]\w*|\d[\w.]*|<>|!=|<=|>=|::|\|\||<@|@>|&&|\S/g;

function tokensOf(segments: readonly PredicateSegment[]): Token[] {
	return segments.flatMap((s): Token[] => {
		if ('column' in s) return [{ column: s.column }];
		return (s.text.match(LEXEME) ?? []).map((t) =>
			t.startsWith("'") ? { literal: t.slice(1, -1).replace(/''/g, "'") } : { symbol: t.toLowerCase() },
		);
	});
}

const symbolAt = (tokens: readonly Token[], i: number): string | null => {
	const token = tokens[i];
	return token !== undefined && 'symbol' in token ? token.symbol : null;
};

/** The index past any casts (`::text`, `::text[]`) that start at `i`. */
function pastCasts(tokens: readonly Token[], i: number): number {
	while (symbolAt(tokens, i) === '::') {
		i += 2;
		if (symbolAt(tokens, i) === '[') i += 2;
	}
	return i;
}

const EQUALITY: ReadonlySet<string> = new Set(['=', '<>', '!=']);
/** Beside an operand, these bind tighter than a comparison: what is compared is then not the operand alone. */
const BINDS_TIGHTER: ReadonlySet<string> = new Set(['||', '+', '-', '*', '/', '%']);

/** The index past `=`, `<>` or `IS [NOT] DISTINCT FROM` starting at `i`; `null` when none does. */
function pastEquality(tokens: readonly Token[], i: number): number | null {
	const first = symbolAt(tokens, i);
	if (first !== null && EQUALITY.has(first)) return i + 1;
	if (first !== 'is') return null;
	const from = symbolAt(tokens, i + 1) === 'not' ? i + 2 : i + 1;
	return symbolAt(tokens, from) === 'distinct' && symbolAt(tokens, from + 1) === 'from' ? from + 2 : null;
}

/** A literal that is a whole operand at `i`. */
function literalAt(tokens: readonly Token[], i: number): string[] {
	const token = tokens[i];
	if (token === undefined || !('literal' in token)) return [];
	const next = symbolAt(tokens, pastCasts(tokens, i + 1));
	return next !== null && BINDS_TIGHTER.has(next) ? [] : [token.literal];
}

/** The literals standing alone in the list that `open` starts, up to its `close`. */
function listed(tokens: readonly Token[], open: number, close: string): string[] {
	const found: string[] = [];
	let depth = 0;
	for (let i = open; i < tokens.length; i++) {
		const symbol = symbolAt(tokens, i);
		if (symbol === '(' || symbol === '[') depth++;
		else if (symbol === ')' || symbol === ']') {
			if (--depth === 0 && symbol === close) break;
		}
		const starts = depth === 1 && (i === open || symbol === ',');
		const token = tokens[i + 1];
		if (!starts || token === undefined || !('literal' in token)) continue;
		const after = symbolAt(tokens, pastCasts(tokens, i + 2));
		if (after === ',' || after === close) found.push(token.literal);
	}
	return found;
}

/** What the column at `i` is compared with, reading on from it. */
function comparedAfter(tokens: readonly Token[], i: number, isArray: boolean): string[] {
	const before = symbolAt(tokens, i - 1);
	if (before !== null && BINDS_TIGHTER.has(before)) return [];
	let at = pastCasts(tokens, i + 1);
	const equal = pastEquality(tokens, at);
	if (equal !== null) {
		const quantifier = symbolAt(tokens, equal);
		// The elements `ANY` / `ALL` reads are what the column is compared with: for an array column, arrays.
		if (isArray) return quantifier === 'array' ? listed(tokens, equal + 1, ']') : [];
		if ((quantifier === 'any' || quantifier === 'all') && symbolAt(tokens, equal + 2) === 'array') return listed(tokens, equal + 3, ']');
		return literalAt(tokens, equal);
	}
	if (symbolAt(tokens, at) === 'not') at++;
	const operator = symbolAt(tokens, at);
	if (operator === 'in' && symbolAt(tokens, at + 1) === '(') return isArray ? [] : listed(tokens, at + 1, ')');
	if ((operator === '<@' || operator === '@>' || operator === '&&') && symbolAt(tokens, at + 1) === 'array') {
		return listed(tokens, at + 2, ']');
	}
	return [];
}

/** The column a literal at `i` is compared with, reading on from it (`'x' = status`), and whether through `ANY` / `ALL`. */
function columnsAfter(tokens: readonly Token[], i: number): { column: string; quantified: boolean }[] {
	const before = symbolAt(tokens, i - 1);
	if (before !== null && BINDS_TIGHTER.has(before)) return [];
	const equal = pastEquality(tokens, pastCasts(tokens, i + 1));
	if (equal === null) return [];
	const any = (symbolAt(tokens, equal) === 'any' || symbolAt(tokens, equal) === 'all') && symbolAt(tokens, equal + 1) === '(';
	const at = any ? equal + 2 : equal;
	const token = tokens[at];
	if (token === undefined || !('column' in token)) return [];
	const next = symbolAt(tokens, pastCasts(tokens, at + 1));
	return next !== null && BINDS_TIGHTER.has(next) ? [] : [{ column: token.column, quantified: any }];
}

/**
 * Throws when `segments` compares an enum column of `columns` with a literal that isn't one of its choices. `rule` is
 * how the message names what the author wrote.
 */
export function assertKnownChoices(
	segments: readonly PredicateSegment[],
	columns: readonly Pick<ColumnFact, 'name' | 'choices' | 'isArray'>[],
	rule: string,
): void {
	const choicesOf = new Map(columns.flatMap((c) => (c.choices === null || c.choices.length === 0 ? [] : [[c.name, c.choices] as const])));
	const arrays = new Set(columns.filter((c) => c.isArray).map((c) => c.name));
	const tokens = tokensOf(segments);
	const refuse = (column: string, value: string) => {
		const choices = choicesOf.get(column);
		if (choices === undefined || choices.includes(value)) return;
		throw new Error(`${rule}: '${value}' is not a choice of '${column}'. Its choices are ${choices.join(', ')}.`);
	};
	tokens.forEach((token, i) => {
		if ('column' in token) for (const value of comparedAfter(tokens, i, arrays.has(token.column))) refuse(token.column, value);
		else if ('literal' in token) {
			for (const { column, quantified } of columnsAfter(tokens, i)) {
				if (quantified || !arrays.has(column)) refuse(column, token.literal);
			}
		}
	});
}
