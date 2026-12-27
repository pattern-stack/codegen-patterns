/**
 * Changing `codegen.config.yaml`, as text (ACCESS-2c-1, `docs/specs/ACCESS-2c-1.md`): adding to a list or a map, and setting
 * one value.
 *
 * One function says what to change: the message `entity new` stops with prints it, and an install applies it. So what a
 * person pastes is what codegen would have written. The file is read with the YAML parser's own ranges and is never
 * written back through it: every other line, comment and line ending stays as it was.
 */

import { isAlias, isMap, isScalar, isSeq, parseDocument, type Node, type Pair } from 'yaml';

import type { AccessEdit } from '../../derived/access/types.js';

/** The 1-based line `offset` is on. */
function lineAt(source: string, offset: number): number {
	return source.slice(0, offset).split('\n').length;
}

/** How far into its line `offset` is. */
function columnAt(source: string, offset: number): number {
	return offset - (source.lastIndexOf('\n', offset - 1) + 1);
}

/** The line a node's text ends on. The parser's range of a block list or map can run on to the next line's start. */
function lastLineOf(source: string, node: Node): number {
	const [from, to] = node.range!;
	return lineAt(source, from + source.slice(from, to).trimEnd().length);
}

const indented = (column: number, text: string) => ' '.repeat(column) + text;

/** Items to add together, each as YAML that stands in a one-line list too, under their comment. */
export interface ItemGroup {
	readonly items: readonly string[];
	/** Put above the items, where the list has a line for each. */
	readonly note?: readonly string[];
}

/**
 * What adding `groups` to the list at `path` does to the text, or null where a parent is written on one line
 * (`access: { … }`): that is not edited.
 */
export function addToAccessList(source: string, path: readonly string[], groups: readonly ItemGroup[]): AccessEdit | null {
	const items = groups.flatMap((g) => g.items);
	const aLineEach = (column: number) =>
		groups.flatMap((g) => [...(g.note ?? []).map((n) => indented(column, `# ${n}`)), ...g.items.map((item) => indented(column, `- ${item}`))]);
	const doc = parseDocument(source);
	const list = doc.getIn(path, true);
	if (isSeq(list)) {
		const last = list.items.at(-1) as Node | undefined;
		if (list.flow || last === undefined) {
			const [from, to] = list.range!;
			const at = last ? last.range![1] : from + 1;
			return splice(source, [from, to], at, (last ? ', ' : '') + items.join(', '));
		}
		// The list's text starts at its first dash. An item's doesn't: `- &everything { … }` starts after the anchor.
		const column = columnAt(source, list.range![0]);
		return {
			line: lastLineOf(source, last) + 1,
			replaces: 0,
			lines: aLineEach(column),
		};
	}
	const end = list === undefined ? endOfMap(source, doc.getIn(path.slice(0, -1), true)) : null;
	return end && { line: end.line, replaces: 0, lines: [indented(end.column, `${path.at(-1)}:`), ...aLineEach(end.column + 2)] };
}

/** Where the value at `path` is written out: `path` itself, or the anchor's place when it, or a parent of it, is an alias. */
export function writtenAt(source: string, path: readonly string[]): string[] {
	const doc = parseDocument(source);
	let at = [...path];
	for (let depth = 1; depth <= at.length; depth++) {
		const node = doc.getIn(at.slice(0, depth), true);
		const anchor = isAlias(node) ? pathOf(doc.contents, node.resolve(doc)) : null;
		if (anchor === null) continue;
		at = [...anchor, ...at.slice(depth)];
		depth = anchor.length;
	}
	return at;
}

/** The keys that lead to `node` in a map of maps. */
function pathOf(map: unknown, node: unknown): string[] | null {
	if (!isMap(map)) return null;
	for (const { key, value } of map.items) {
		const rest = value === node ? [] : pathOf(value, node);
		if (rest !== null) return [String(key), ...rest];
	}
	return null;
}

/** Where a new key goes in a map: after its last, at the column of the others. Null for a map written on one line, or empty. */
function endOfMap(source: string, map: unknown): { line: number; column: number; step: number } | null {
	if (!isMap(map) || map.flow || map.items.length === 0) return null;
	const pairs = map.items as Pair<Node, Node | null>[];
	const column = columnAt(source, pairs[0]!.key.range![0]);
	const { key, value } = pairs.at(-1)!;
	const inside = pairs.map((p) => p.value).find((v) => isMap(v) && !v.flow && v.items.length > 0) as { items: Pair<Node>[] } | undefined;
	return {
		line: lastLineOf(source, value?.range ? value : key) + 1,
		column,
		step: inside ? columnAt(source, inside.items[0]!.key.range![0]) - column : 2,
	};
}

/**
 * What adding the key at `path`, itself a map of one-line values, does to the text, indented as its neighbours are. Null
 * where a parent is written on one line.
 */
export function addToAccessMap(source: string, path: readonly string[], values: Readonly<Record<string, string>>): AccessEdit | null {
	const end = endOfMap(source, parseDocument(source).getIn(path.slice(0, -1), true));
	return (
		end && {
			line: end.line,
			replaces: 0,
			lines: [indented(end.column, `${path.at(-1)}:`), ...Object.entries(values).map(([key, value]) => indented(end.column + end.step, `${key}: ${value}`))],
		}
	);
}

/** The lines of `source` that `range` stands on, with `text` put at `at` (in place of `over` characters there). */
function splice(source: string, [from, to]: readonly [number, number, ...number[]], at: number, text: string, over = 0): AccessEdit {
	const next = source.slice(0, at) + text + source.slice(at + over);
	const line = lineAt(source, from);
	const replaces = lineAt(source, Math.max(from, to - 1)) - line + 1;
	return { line, replaces, lines: next.split('\n').slice(line - 1, line - 1 + replaces).map(withoutCr) };
}

/**
 * What setting `block.key` to `value` does to the text: the value in its place, or the key in the block that is there, on
 * one line or on several, or the block at the end when there is none: never a second one. Null when the block or the
 * value is something else (an anchor's copy), which codegen doesn't edit.
 */
export function setInBlock(source: string, block: string, key: string, value: string): AccessEdit | null {
	const doc = parseDocument(source);
	const at = doc.getIn([block, key], true);
	if (isScalar(at)) return splice(source, at.range!, at.range![0], value, at.range![1] - at.range![0]);
	if (at !== undefined) return null;
	const map = doc.get(block, true) as Node | undefined;
	if (map === undefined) {
		const end = appendToConfig(source, `${block}:\n  ${key}: ${value}`);
		return { ...end, lines: end.lines.slice(1) };
	}
	if (isMap(map) && map.flow) {
		const last = map.items.at(-1) as Pair<Node, Node | null> | undefined;
		return splice(source, map.range!, last ? (last.value ?? last.key).range![1] : map.range![0] + 1, `${last ? ',' : ''} ${key}: ${value}${last ? '' : ' '}`);
	}
	const end = endOfMap(source, map);
	return end && { line: end.line, replaces: 0, lines: [indented(end.column, `${key}: ${value}`)] };
}

const withoutCr = (line: string) => line.replace(/\r$/, '');

/** Adding `block` at the end of the text, a blank line before it. */
export function appendToConfig(source: string, block: string): AccessEdit {
	const lines = source.split('\n');
	const atEnd = lines.at(-1) === '' ? lines.length : lines.length + 1;
	return { line: atEnd, replaces: 0, lines: ['', ...block.split('\n')] };
}

/**
 * The order edits are made in, by codegen or by hand: from the last line up, so a line number is still right when the one
 * before is made. Where several go after one line, the outermost is first and each next lands above it: `nobody:`, then a
 * role, then an item of the last role's list. A line that is replaced comes before what goes in above it.
 */
export function fromTheLastUp(a: AccessEdit, b: AccessEdit): number {
	const column = ({ lines }: AccessEdit) => (lines.find((l) => l.trim() !== '') ?? '').search(/\S|$/);
	return b.line - a.line || b.replaces - a.replaces || column(a) - column(b);
}

/** The text with every edit made. */
export function applyAccessEdits(source: string, edits: readonly AccessEdit[]): string {
	const cr = source.includes('\r\n') ? '\r' : '';
	// With Windows line endings and none at the end, the last line has no `\r`. It gets one while the edits are made, since it
	// may not stay the last, and whichever line is last then gives it back.
	const open = cr !== '' && !source.endsWith('\n');
	const lines = (open ? source + cr : source).split('\n');
	for (const edit of [...edits].sort(fromTheLastUp)) {
		lines.splice(edit.line - 1, edit.replaces, ...edit.lines.map((line) => line + cr));
	}
	const text = lines.join('\n');
	return open ? text.slice(0, -cr.length) : text;
}
