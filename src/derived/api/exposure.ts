/**
 * Which ways in an entity has (ADR-051 §2): the ONE reader of `api:`, `expose:` and `generate.commands`. The routes, the
 * tRPC router, the MCP tools, the shapes, the include allowlist, the OpenAPI document, the feeds and the frontend all
 * ask here, so no two of them can disagree about whether an entity can be reached.
 *
 * Both spellings of a definition fit: raw YAML with a key absent, and the parsed form whose default filled it in.
 *
 * Hygen-safe: reached from `entity-locals.js`.
 */

import { WAYS_IN_NAMES, type WayIn } from '../../schema/expose.js';
import type { YamlPath } from './types.js';

/** A way to an entity over the network: a way in, or its rows streamed (`sync:`). */
export type NetworkWay = WayIn | 'sync';

/** Yes, or no with the line of the entity's YAML that says so. */
export type Exposure = { readonly exposed: true } | { readonly exposed: false; readonly at: YamlPath };

/** What the answer is read from: pass the whole definition, so no line of it goes unread. */
export interface ExposureInput {
	readonly entity: { readonly name: string; readonly expose?: readonly WayIn[] };
	readonly api?: boolean | { readonly enabled?: boolean } | null;
	readonly generate?: { readonly commands?: boolean } | null;
}

/**
 * The line that turns the entity's generated commands off (H-1), `generate: { commands: false }`, or null when it has
 * them. Off, no way in has anything to run: the entity gets no commands file, no entry in the commands table, no route.
 */
export function commandsDisabledBy(definition: Pick<ExposureInput, 'generate'>): YamlPath | null {
	return definition.generate?.commands === false ? ['generate', 'commands'] : null;
}

/** One line that can close a way, or null when it does not. */
type Gate = (definition: ExposureInput, way: NetworkWay) => YamlPath | null;

/** `api: false` (or `api: { enabled: false }`): not on the network at all (ADR-043 §6). */
const network: Gate = ({ api }) => {
	if (api === false) return ['api'];
	return typeof api === 'object' && api !== null && api.enabled === false ? ['api', 'enabled'] : null;
};
/** `expose:` lists the ways in, and this is not one of them. Absent: every way in. */
const listed: Gate = ({ entity }, way) => (entity.expose && !(entity.expose as readonly string[]).includes(way) ? ['entity', 'expose'] : null);

/** Which lines each way answers to, first closed wins. A feed runs no command, and `sync:` is its own switch. */
const GATES: Readonly<Record<NetworkWay, readonly Gate[]>> = {
	rest: [network, commandsDisabledBy, listed],
	trpc: [network, commandsDisabledBy, listed],
	mcp: [network, commandsDisabledBy, listed],
	sync: [network],
};

export function exposure(definition: ExposureInput, way: NetworkWay): Exposure {
	for (const gate of GATES[way]) {
		const at = gate(definition, way);
		if (at !== null) return { exposed: false, at };
	}
	return { exposed: true };
}

/** The ways in the entity's YAML leaves open. Which of them the project generates is `projectWaysIn`'s. */
export function waysInOf(definition: ExposureInput): WayIn[] {
	return WAYS_IN_NAMES.filter((way) => exposure(definition, way).exposed);
}

/** The line that closed a way, as its author wrote it. */
const LINES: Readonly<Record<string, string>> = { api: "'api: false'", generate: "'generate: { commands: false }'", entity: "'expose:'" };

/** What says an entity has no way in, for a message about one that has none (`waysInOf` is empty). */
export function closedBy(definition: ExposureInput): string {
	const closed = exposure(definition, 'rest');
	if (closed.exposed) throw new Error(`'${definition.entity.name}' has a way in`);
	return LINES[closed.at[0] as string]!;
}
