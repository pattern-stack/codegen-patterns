/**
 * Pure detector for a subsystem's top-level config block inside a
 * `codegen.config.yaml` source string.
 *
 * Filed under #121 (F13). The CLI uses this to decide whether to invoke the
 * `codegen-config-<name>-block.ejs.t` Hygen template on `subsystem install`:
 *
 *   - 'missing'     → inject the default block (first-install behaviour).
 *   - 'present'     → skip the template (default) or overwrite it
 *                     (`--force-config`, which stops over settings it would
 *                     lose unless `--yes`). Either way, never clobber silently.
 *   - 'parse-error' → refuse to proceed; bail with a clear error.
 *
 * No filesystem access. No YAML mutation. Callers pass in the raw YAML source.
 */
import { parse as parseYaml, parseDocument } from 'yaml';

export type ConfigBlockState = 'missing' | 'present' | 'parse-error';

export type SubsystemName =
	| 'jobs'
	| 'events'
	| 'cache'
	| 'storage'
	| 'integration'
	| 'bridge'
	| 'openapi'
	| 'observability'
	| 'auth';

/**
 * Detect whether a subsystem's top-level config block is present in a
 * `codegen.config.yaml` source string.
 *
 * A block counts as 'present' when the top-level YAML map contains the
 * subsystem's name as a key, regardless of value shape — `jobs:` bare,
 * `jobs: null`, `jobs: {}`, and `jobs:\n  backend: drizzle` all qualify.
 *
 * Commented-out lines (`# jobs:`) and string values that merely *contain*
 * the subsystem name (e.g. a description field that mentions "jobs") do NOT
 * register as present — the check is on top-level keys only.
 *
 * A YAML parse failure returns 'parse-error' rather than throwing so the
 * caller can emit a clean user-facing message and bail.
 */
export function detectConfigBlock(
	yamlSource: string,
	subsystem: SubsystemName,
): ConfigBlockState {
	let parsed: unknown;
	try {
		parsed = parseYaml(yamlSource);
	} catch {
		return 'parse-error';
	}

	// Empty / whitespace-only / comments-only YAML parses to `null` or
	// `undefined` — treated as an empty map with no keys.
	if (parsed === null || parsed === undefined) {
		return 'missing';
	}

	// Non-object roots (top-level scalar or array) — no block possible.
	if (typeof parsed !== 'object' || Array.isArray(parsed)) {
		return 'missing';
	}

	const map = parsed as Record<string, unknown>;
	return Object.prototype.hasOwnProperty.call(map, subsystem)
		? 'present'
		: 'missing';
}

/**
 * Remove a subsystem's top-level block from a `codegen.config.yaml` source,
 * returning the rewritten YAML text. Used by the `--force-config` path so
 * the downstream Hygen inject (with `skip_if: "<name>:"`) can re-append a
 * fresh default block without fighting `skip_if`.
 *
 * Uses `yaml@2`'s Document API, which preserves comments and anchors on
 * siblings of the removed key. The returned string is guaranteed to parse
 * cleanly; callers may rely on a downstream `detectConfigBlock` returning
 * 'missing' afterwards.
 *
 * Throws if the source fails to parse. Callers should gate this behind
 * `detectConfigBlock(...) !== 'parse-error'`.
 */
export function stripConfigBlock(
	yamlSource: string,
	subsystem: SubsystemName,
): string {
	const doc = parseDocument(yamlSource);
	if (doc.errors.length > 0) {
		throw new Error(
			`Cannot strip ${subsystem} block: YAML parse errors — ${doc.errors
				.map((e) => e.message)
				.join('; ')}`,
		);
	}
	doc.delete(subsystem);
	return doc.toString();
}

/** The leaves of a block by their dotted path. A list is one leaf. */
function leaves(value: unknown, at: string, into: Map<string, string>): Map<string, string> {
	if (value === null || value === undefined) return into;
	if (typeof value === 'object' && !Array.isArray(value)) {
		for (const [key, child] of Object.entries(value)) leaves(child, `${at}.${key}`, into);
		return into;
	}
	return into.set(at, JSON.stringify(value));
}

/** A setting replacing a block would lose: its dotted path, its value, and the new one unless the key goes. */
export interface LostSetting {
	key: string;
	old: unknown;
	new?: unknown;
}

/** The subsystem's block of a YAML source that has one. */
export function blockOf(source: string, subsystem: SubsystemName): Record<string, unknown> {
	return (parseYaml(source) as Record<string, Record<string, unknown>>)[subsystem]!;
}

/**
 * The settings replacing `current`'s block with `fresh`'s would lose. A key `fresh` adds loses nothing, and neither
 * does a comment.
 */
export function settingsLost(current: string, fresh: string, subsystem: SubsystemName): LostSetting[] {
	const block = (source: string) => leaves(blockOf(source, subsystem), subsystem, new Map());
	const after = block(fresh);
	return [...block(current)]
		.filter(([key, value]) => after.get(key) !== value)
		.map(([key, value]) => {
			const next = after.get(key);
			return { key, old: JSON.parse(value), ...(next === undefined ? {} : { new: JSON.parse(next) }) };
		});
}

/** Every comment in a YAML source, by its text, with how often it is there. */
function comments(source: string): Map<string, number> {
	const found = new Map<string, number>();
	for (const line of source.split('\n')) {
		const comment = /(?:^|\s)(#.*?)\s*$/.exec(line)?.[1];
		if (comment) found.set(comment, (found.get(comment) ?? 0) + 1);
	}
	return found;
}

/**
 * Whether replacing `current`'s block with `fresh`'s takes a comment with it: one the file has now and would not have
 * then. A comment just above the block's key goes with the block.
 */
export function commentsLost(current: string, fresh: string, subsystem: SubsystemName): boolean {
	const after = comments(`${stripConfigBlock(current, subsystem)}\n${fresh}`);
	return [...comments(current)].some(([comment, times]) => (after.get(comment) ?? 0) < times);
}

