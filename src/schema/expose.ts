/**
 * `expose:`: which ways in an entity has (ADR-051 §2). The words, once: the entity schema reads them here, and so do
 * the one reader of the key (`src/derived/api/exposure.ts`) and the table of what each way in adds
 * (`src/targets/ways-in.ts`).
 *
 * Ships in the package's `files` (the entity schema does), so it may import only `./zod.js`.
 */

import { z } from './zod.js';
import { EXPOSE_ELECTRIC_IS_SYNC } from './sync.js';

/** The ways in: REST routes, tRPC procedures, MCP tools. Streaming an entity's rows is not one: `sync:` owns that. */
export const WAYS_IN_NAMES = ['rest', 'trpc', 'mcp'] as const;
export type WayIn = (typeof WAYS_IN_NAMES)[number];

/** Words the key once took, each refused saying what to write. */
const NOT_A_WAY_IN: Readonly<Record<string, string>> = {
	electric: EXPOSE_ELECTRIC_IS_SYNC,
	repository: `'repository' is not a way in: every entity has one. Delete the whole 'expose' line, unless you mean to hide the entity: it lists ways in (${WAYS_IN_NAMES.join(', ')})`,
};

export const ExposeSchema = z
	.array(
		z.enum(WAYS_IN_NAMES, {
			error: (issue) => (typeof issue.input === 'string' ? NOT_A_WAY_IN[issue.input] : undefined),
		}),
	)
	.min(1, {
		error: "'expose: []' leaves no way in. To hide the entity from the network, write 'api: false' at the top level",
	});

/** `expose:` beside a line that already leaves no way in: two answers to one question. */
export const EXPOSE_BESIDE_API_FALSE =
	"'expose' lists ways in, and 'api: false' says there are none. Keep one: 'expose' to say which, or 'api: false' to hide the entity from the network";
export const EXPOSE_BESIDE_COMMANDS_FALSE =
	"'expose' lists ways in, and 'generate: { commands: false }' leaves none: every way in runs the entity's commands. Keep one";
