/**
 * An encrypted column never leaves the app (USER-1). An entity with a column named `<something>_encrypted` that a caller
 * would be given stops generation, naming what gives it out and the lines that close the entity.
 *
 * What gives a column out is asked of the readers that decide it: the ways in (`waysInOf`) this project generates, its
 * commands (`commandsDisabledBy`), and the live feeds (`asksForFeed`, `linkFeed`). A way in and a command answer with the row
 * as it is read, so with every column of the table; a feed carries `outputColumns`.
 *
 * Two columns leave although the entity they are on is closed, so they are asked about where they leave:
 * - **a base's**: a kind is read flat, with its base's columns, whatever the base's own `api:` says;
 * - **a link's** (`pattern: Junction`), which has no `api:` to close: by its feed, or by an include that names its rows.
 *
 * Every other way to a closed entity is shut already. What a way in reads leaves out a reference to one and a part that is
 * one (`ShapeHop.exposed`), and an include through one is refused (`buildIncludeAllowlists`).
 *
 * Not in `package.json` `files`: CLI-only, like `neighbours.ts`.
 */

import { kebab } from '../../config/file-naming.js';
import { junctionIdentity, buildRelationGraph } from '../../emitters/relations/build-graph.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import type { EntityDefinition } from '../../schema/entity-definition.schema.js';
import type { WayIn } from '../../schema/expose.js';
import { inheritsOf } from '../../schema/inheritance.js';
import type { SyncMode } from '../../schema/sync.js';
import { wayInRow } from '../../targets/ways-in.js';
import { deriveFieldFacts } from '../columns/fields.js';
import { linkFeed } from '../sync/link.js';
import { asksForFeed, resolveSync } from '../sync/mode.js';
import { changedTogether, togetherInput } from '../sync/together.js';
import { fieldColumn, outputColumns } from '../tables/columns.js';
import { entityTableColumns } from '../tables/entity.js';
import type { ColumnFact, ColumnKind } from '../tables/types.js';
import { commandsDisabledBy, exposure, waysInOf } from './exposure.js';
import { allowedIncludes, type AllowedInclude } from './neighbours.js';

export interface EncryptedInput {
	readonly relations: RelationsEmitContext;
	/** What the project generates: its ways in (`projectWaysIn`), and whether an entity gets commands. */
	readonly ways: readonly WayIn[];
	readonly commands: boolean;
	/** What an entity with no `sync:` of its own resolves to (`projectSyncMode`), and whether there is a browser (`emitsFrontend`). */
	readonly projectMode: SyncMode;
	readonly frontend: boolean;
}

export interface EncryptedIssue {
	readonly on: 'entity' | 'link';
	readonly name: string;
	readonly message: string;
	/** What to change, one edit each. With all of them made, the set generates. */
	readonly edits: readonly string[];
}

/** Whether a column of a kind can hold a ciphertext: `is_encrypted`, a boolean, only says there is one. */
const HOLDS_CIPHERTEXT: Readonly<Record<ColumnKind, boolean>> = {
	string: true,
	json: true,
	uuid: true,
	enum: true,
	boolean: false,
	integer: false,
	decimal: false,
	date: false,
	instant: false,
};

/** A field may be spelled `token_encrypted`, `tokenEncrypted` or `TOKEN_ENCRYPTED`, and its column with it. */
const encryptedOf = (columns: readonly ColumnFact[]): string[] =>
	columns.filter((c) => HOLDS_CIPHERTEXT[c.kind] && kebab(c.name).endsWith('-encrypted')).map((c) => c.name);

/** `a`, `a and b`, `a, b and c`. */
const list = (words: readonly string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);
const quoted = (names: readonly string[]) => list(names.map((n) => `'${n}'`));

const RULE = "A column whose name ends in '_encrypted' never leaves the app";

export function encryptedIssues(input: EncryptedInput): EncryptedIssue[] {
	const { relations, projectMode } = input;
	const { definitions, junctions, tenancyColumn } = relations;
	const includes = allowedIncludes(relations);
	const browserGraph = input.frontend ? buildRelationGraph(relations) : null;

	const definitionOf = (name: string): EntityDefinition => definitions.get(name)!;
	const columnsOf = (definition: EntityDefinition): ColumnFact[] => entityTableColumns({ definition, definitionOf, tenancyColumn, behaviorsTimezone: false });
	const hasFeed = (definition: EntityDefinition) => exposure(definition, 'sync').exposed && asksForFeed(definition, projectMode);

	/** What an entity would give out, and what gives it out; `null`: nothing. */
	const openOf = (definition: EntityDefinition) => {
		const columns = columnsOf(definition);
		const base = inheritsOf(definition)?.base;
		const inRow = encryptedOf(columns);
		const fromBase = base === undefined ? [] : encryptedOf(columnsOf(definitionOf(base)));
		const inFeed = encryptedOf(outputColumns(columns));

		const ways = waysInOf(definition).filter((way) => input.ways.includes(way));
		const commands = input.commands && commandsDisabledBy(definition) === null;
		// A feed streams the entity's own table; every other way reads a kind with its base.
		const feed = inFeed.length > 0 && hasFeed(definition);
		const read = inRow.length + fromBase.length > 0 && (ways.length > 0 || commands);
		if (!read && !feed) return null;

		const own = read ? inRow : inFeed;
		return {
			definition,
			columns: [...(own.length > 0 ? [list(own)] : []), ...(read && fromBase.length > 0 ? [`${list(fromBase)} of its base '${base}'`] : [])],
			through: [...ways.map((way) => wayInRow(way).label), ...(commands ? ['the commands table'] : []), ...(feed ? ['a live feed'] : [])],
			commands,
			// Its own `api.includes` would be refused beside `commands: false`.
			network: ways.length > 0 || feed || (typeof definition.api === 'object' && definition.api.includes !== undefined),
		};
	};
	const entities = [...definitions.values()].sort((a, b) => a.entity.name.localeCompare(b.entity.name));
	const open = entities.flatMap((definition) => openOf(definition) ?? []);
	/** The paths to take out of the entities that stay open; one that is closed too loses its whole `api:` block. */
	const includesOf = (table: string) => includes.filter((i) => i.table === table && !open.some((o) => o.definition.entity.name === i.reader));

	const entityIssue = ({ definition, columns, through, commands, network }: (typeof open)[number]): EncryptedIssue => {
		const { name, plural, sync, expose } = definition.entity;
		const edits = [
			...(network ? ["set 'api: false' at the top level"] : []),
			...(commands ? [commandsEdit(definition)] : []),
			...(expose ? [`delete 'expose: [${expose.join(', ')}]' under 'entity:'`] : []),
			...(network && sync !== undefined && resolveSync(sync, projectMode).mode === 'electric' ? [syncEdit(changedWhenClosed(name))] : []),
			...includeEdits(includesOf(plural)),
		];
		return {
			on: 'entity',
			name,
			message:
				`'${name}' would give out ${columns.join(', and ')} through ${list(through)}. ${RULE}, so close the entity. ` +
				'The app still reads it through its service, and a route of your own gives out what you choose. ' +
				'Route files from an earlier run stay on disk, unused: delete them. What to write:',
			edits,
		};
	};

	/** Who writes `sync: api` with an entity once it is closed: one with no way in is not in the browser, so only its family. */
	const changedWhenClosed = (name: string): string[] => {
		const closed = { ...relations, definitions: new Map(definitions).set(name, { ...definitionOf(name), api: false }) };
		return changedTogether(name, togetherInput(closed, projectMode, browserGraph));
	};

	const linkIssue = (junction: RelationsEmitContext['junctions'][number]): EncryptedIssue[] => {
		const { name, tableVar } = junctionIdentity(junction);
		// The columns a link has of itself are its ends' keys and its dates: only a declared field can have the name.
		const columns = encryptedOf(deriveFieldFacts(junction.fields ?? {}, name, null).map((f) => fieldColumn(f)));
		if (columns.length === 0) return [];
		const feed = linkFeed(junction.between, (end) => hasFeed(definitionOf(end))).live;
		const named = includesOf(tableVar);
		if (!feed && named.length === 0) return [];
		const through = [...(feed ? ['a live feed'] : []), ...new Set(named.map((i) => `an include of '${i.reader}'`))];
		// One end that stops syncing ends the feed. In a browser what refers to it stops too, and the other end does.
		const notLive = () => changedTogether(junction.between[0], togetherInput(relations, projectMode, browserGraph));
		return [
			{
				on: 'link',
				name,
				message:
					`The link '${name}' would give out ${list(columns)} through ${list(through)}. ${RULE}: ` +
					"move it to an entity with no way in, or keep the link's rows inside. What to write:",
				edits: [...(feed ? [syncEdit(notLive())] : []), ...includeEdits(named)],
			},
		];
	};

	return [...open.map(entityIssue), ...junctions.flatMap(linkIssue)];
}

/** The whole `generate:` line, with what the entity already says there kept. */
const commandsEdit = ({ generate }: EntityDefinition): string =>
	`set 'generate: { ${generate?.writes === false ? 'writes: false, ' : ''}commands: false }' at the top level`;

const syncEdit = (entities: readonly string[]): string => `set 'sync: api' under 'entity:' of ${quoted(entities)}`;

const includeEdits = (includes: readonly AllowedInclude[]): string[] =>
	includes.map(({ reader, at, path }) => `take '${path}', and every path through it, out of '${at}' of '${reader}'`);
