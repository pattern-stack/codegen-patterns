/**
 * `description:` on an entity or a field (MCP-1): what it means, in a sentence or two, for whoever reads the API without
 * reading the code. The OpenAPI schemas print it, and so does MCP's `describe_entities`. The one reader is
 * `descriptionOf`, over raw YAML and the parsed definition alike. One that is missing stays missing: nothing makes one up.
 *
 * Hygen-safe: no imports.
 */

/** Long enough for two sentences. A model reads it on every description, so it is not a place for documentation. */
export const DESCRIPTION_MAX_LENGTH = 300;

export const DESCRIPTION_EMPTY = "'description' is empty: say what it means in a sentence or two, or leave the key out";
export const DESCRIPTION_TOO_LONG = `'description' is a sentence or two, ${DESCRIPTION_MAX_LENGTH} characters at most`;

/** It on one line, however the YAML folds it. */
export function oneLine(text: string): string {
	return text.trim().replace(/\s+/g, ' ');
}

/** What an entity's or a field's block says it means, or null when it doesn't say. */
export function descriptionOf(declared: { readonly description?: unknown } | null | undefined): string | null {
	const text = typeof declared?.description === 'string' ? oneLine(declared.description) : '';
	return text === '' ? null : text;
}
