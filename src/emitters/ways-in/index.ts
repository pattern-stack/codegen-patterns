/**
 * The text each way in emits (ADR-051): `<generated>/<file>`, a view of the commands, from its row in `WAYS_IN`
 * (`src/targets/ways-in.ts`). One renderer per way in with a supported target, typed so that one without does not
 * compile; no reader branches on the value.
 *
 * What every one keeps to: its file exports the row's `handlerFunction`, `(app) => WayInHandler`
 * (`runtime/requester.ts`), which answers a web `Request`. The HTTP layer mounts it under the workspace's prefix and at
 * the root, and hands it who is asking, looked up once for the request; the handler answers a refusal in its own words.
 */
import type { DayMap } from '../../../runtime/days.js';
import type { EntityDescription } from '../../derived/api/describe.js';
import type { EntityCommand, CreatePart } from '../../derived/api/types.js';
import type { RenderedWayIn } from '../../targets/ways-in.js';
import { mcpRenderer } from './mcp.js';
import { trpcRenderer } from './trpc.js';

/** One entity exposed to the way in: where its commands are, and what they run on. */
export interface WayInEntity {
	readonly entity: string;
	readonly plural: string;
	/** Its module in the composition (`crm`), and its key there (`contact`): `app.module('crm').contact.useCases`. */
	readonly module: string;
	readonly key: string;
	/** The export that lists its commands, and that file's import specifier. The list is in `commands`' order. */
	readonly commandsConst: string;
	readonly commandsImport: string;
	readonly commands: readonly EntityCommand[];
	/** The lists of parts its create takes (`createPartsOf`, PART-4), as the derived surface has them. */
	readonly createParts: readonly CreatePart[];
	/** What it holds, naming no entity this way in does not have (`describeEntities`). */
	readonly description: EntityDescription;
}

/** A hand-written list of commands, and the ones of it this way in offers. */
export interface WayInHandWritten {
	/** The typed export of `<generated>/commands.ts` that lists them. */
	readonly listConst: string;
	/** What they run on, as an expression over `app`. */
	readonly apis: string;
	readonly offered: readonly { readonly index: number; readonly command: string; readonly name: string; readonly effect: EntityCommand['effect'] }[];
}

export interface WayInInput {
	readonly banner: string;
	/** The import specifier of its runtime module, of the commands' runtime (`runtime/commands.ts`), of `<generated>/commands` and of `WayInHandler`. */
	readonly runtimeImport: string;
	readonly commandRuntimeImport: string;
	/** The import specifier of `runtime/days.ts`, and where results hold a day with no time (`deriveDays`). */
	readonly daysImport: string;
	readonly days: DayMap;
	readonly commandsImport: string;
	readonly requesterImport: string;
	/** The import specifier of the OpenAPI registry, whose schema conversion every description shares. */
	readonly openApiImport: string;
	/** The import specifier of the pagination contract. */
	readonly paginationImport: string;
	/** The import specifier of the file that exports `workspaceSource`, or null without identity. */
	readonly workspaceImport: string | null;
	readonly entities: readonly WayInEntity[];
	readonly handWritten: readonly WayInHandWritten[];
}

export interface WayInRenderer {
	/** The whole file. */
	file(input: WayInInput): string;
}

export const WAY_IN_RENDERERS: { readonly [W in RenderedWayIn]: WayInRenderer } = { trpc: trpcRenderer, mcp: mcpRenderer };
