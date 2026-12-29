/**
 * Codegen's Zod (ZOD-0, ZOD-1): every schema codegen owns imports `z` from here.
 *
 * - **Zod 4**, the `zod` dependency, the same Zod the generated apps run (ZOD-1).
 * - **{@link codegenMessages}**, the message rules codegen adds to Zod's: an unknown key that is the rest of a
 *   sentence says to quote the text, and an enum refusal names the value it refused. Zod 4 says `Invalid option: expected one of "string"|"integer"|…`; codegen adds `, received "strng"`, so
 *   a typo is visible in the CLI's one-line error and in Studio's marker. It is passed per parse
 *   (`schema.safeParse(data, { error: codegenMessages })`) where codegen reports issues to an author: the YAML
 *   loaders, the config loader, Studio and the junction prompt. Never `z.config`: Zod 4 keeps that on `globalThis`,
 *   shared by every Zod 4 copy in the process, consumers' pattern schemas included.
 */

import { z } from 'zod';

const english = z.locales.en().localeError;

/** A refused value as the message quotes it; `undefined` (no suffix) for anything that isn't a plain scalar. */
function quoted(input: unknown): string | undefined {
	if (typeof input === 'string') return JSON.stringify(input);
	if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'bigint') return String(input);
	if (input === null) return 'null';
	return undefined;
}

/** The message Zod's English map gives `issue`, or undefined. */
function inEnglish(issue: z.core.$ZodRawIssue): string | undefined {
	const message = english(issue);
	return typeof message === 'string' ? message : message?.message;
}

/**
 * Whether an unknown key is the rest of a sentence: YAML ends a value in a one-line `{ … }` at a comma, and reads what
 * follows as a key of its own, with a space in it and no value.
 */
function cutByAComma(input: unknown, keys: readonly string[]): boolean {
	const object = (input ?? {}) as Record<string, unknown>;
	return keys.some((key) => /\s/.test(key.trim()) && (object[key] === null || object[key] === ''));
}

/**
 * Codegen's error map: Zod's English, plus the refused value on an enum refusal, and what to do about an unknown key
 * that is the rest of a sentence. Pass it per parse.
 */
export const codegenMessages: z.core.$ZodErrorMap = (issue) => {
	if (issue.code === 'unrecognized_keys') {
		const base = inEnglish(issue);
		return base !== undefined && cutByAComma(issue.input, issue.keys)
			? `${base} (in a one-line { … } a comma ends a value: put the text in quotes)`
			: undefined;
	}
	if (issue.code !== 'invalid_value' || issue.values.length < 2) return undefined;
	const value = quoted(issue.input);
	const base = inEnglish(issue);
	return base === undefined || value === undefined ? undefined : `${base}, received ${value}`;
};

/**
 * What an editor should see for a schema whose JSON Schema `z.toJSONSchema` cannot derive, or derives too loosely:
 * `schema.register(editorHints, { jsonSchema })`. Read only by `editorJsonSchema`; the parse never sees it. Each hint
 * is derived from its owner (the behavior registry, a runtime schema), never restated.
 */
export const editorHints = z.registry<{ jsonSchema: Record<string, unknown> }>();

export { z };
