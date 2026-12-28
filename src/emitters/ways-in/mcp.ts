/**
 * `<generated>/mcp.ts` (MCP-1): data only. Each entity exposed to MCP with what it holds and its commands by kind, and the
 * hand-written commands that name a tool. What a tool is, and how it calls a command, is `runtime/mcp.ts`'s alone.
 */
import type { McpCommandKind, McpField, McpRelated, McpToolName, NOT_OFFERED } from '../../../runtime/mcp.js';
import { MAX_PARTS_PER_LIST } from '../../derived/api/parts-in-create.js';
import type { EntityCommand } from '../../derived/api/types.js';
import type { WayInEntity, WayInInput, WayInRenderer } from './index.js';

type Unplaced<All, Placed> = [Exclude<All, Placed>] extends [never] ? true : { unplaced: Exclude<All, Placed> };

/** `tsc` refuses a command kind that no tool runs and `NOT_OFFERED` does not name. */
export const _everyCommandKindIsPlaced: Unplaced<EntityCommand['kind'], McpCommandKind | keyof typeof NOT_OFFERED> = true;

/** The entity tools' names, which no hand-written command may take: a tool added to the runtime does not compile until it is here. */
const ENTITY_TOOLS: Readonly<Record<McpToolName, true>> = {
	describe_entities: true,
	get_record: true,
	find_records: true,
	create_record: true,
	update_record: true,
	delete_record: true,
};

/** A tool's name as every client takes it. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const quoted = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
const strings = (names: readonly string[]): string => `[${names.map(quoted).join(', ')}]`;

function field(f: McpField): string {
	return `{ ${[
		`name: ${quoted(f.name)}`,
		`type: ${quoted(f.type)}`,
		...(f.about === undefined ? [] : [`about: ${quoted(f.about)}`]),
		...(f.one_of === undefined ? [] : [`one_of: ${strings(f.one_of)}`]),
		...(f.min === undefined ? [] : [`min: ${f.min}`]),
		...(f.max === undefined ? [] : [`max: ${f.max}`]),
		...(f.list ? ['list: true'] : []),
		...(f.may_be_empty ? ['may_be_empty: true'] : []),
		...(f.points_at === undefined ? [] : [`points_at: ${quoted(f.points_at)}`]),
	].join(', ')} }`;
}

function related(r: McpRelated): string {
	return `{ ${[
		`name: ${quoted(r.name)}`,
		`entity: ${quoted(r.entity)}`,
		`fields: ${r.fields === 'all' ? quoted(r.fields) : strings(r.fields)}`,
		...(r.may_be_empty ? ['may_be_empty: true'] : []),
		...(r.list ? ['list: true'] : []),
		...(r.comes_with === undefined ? [] : [`comes_with: [${r.comes_with.map(related).join(', ')}]`]),
	].join(', ')} }`;
}

function entity(e: WayInEntity): string {
	const { about, partOf, kindOf, kinds, fields, foundFields, baseFields, queryField, comesWith, includes } = e.description;
	const included = e.commands.flatMap((c) => {
		const paths = c.includeRoute === undefined ? [] : (includes[c.includeRoute] ?? []);
		return paths.length === 0 ? [] : [`${c.kind}: ${strings(paths)}`];
	});
	const has = (...kinds: McpCommandKind[]) => e.commands.some((c) => (kinds as string[]).includes(c.kind));
	const parts = e.createParts.map((p) => `{ name: ${quoted(p.key)}, entity: ${quoted(p.entity)}, at_most: ${MAX_PARTS_PER_LIST} }`);
	// `list` stands for a page however it is found: a search reads the same shape.
	const unasked = [
		{ kind: 'find_by_id', hops: has('find_by_id') ? comesWith.one : [] },
		{ kind: 'list', hops: has('list', 'search') ? comesWith.page : [] },
	].flatMap(({ kind, hops }) => (hops.length === 0 ? [] : [`      ${kind}: [\n${hops.map((r) => `        ${related(r)},`).join('\n')}\n      ],`]));
	return `  ${e.entity}: {
${[
	...(about === null ? [] : [`about: ${quoted(about)},`]),
	...(partOf === null ? [] : [`part_of: ${quoted(partOf)},`]),
	...(kindOf === null ? [] : [`kind_of: ${quoted(kindOf)},`]),
	...(kinds.length === 0 ? [] : [`kinds: ${strings(kinds)},`]),
	`fields: [\n${fields.map((f) => `      ${field(f)},`).join('\n')}\n    ],`,
	...(foundFields === null ? [] : [`found_fields: ${strings(foundFields)},`]),
	...(baseFields.length === 0 ? [] : [`base_fields: ${strings(baseFields)},`]),
	...(queryField === null ? [] : [`query_field: ${quoted(queryField)},`]),
	...(unasked.length === 0 ? [] : [`comes_with: {\n${unasked.join('\n')}\n    },`]),
	...(parts.length === 0 ? [] : [`takes_parts: [${parts.join(', ')}],`]),
	`includes: {${included.length > 0 ? ` ${included.join(', ')} ` : ''}},`,
	`table: ${quoted(e.plural)},`,
	`operations: {\n${e.commands.map((c, index) => `      ${c.kind}: expectCommand('${c.name}', ${e.commandsConst}[${index}]),`).join('\n')}\n    },`,
	`apis: (app) => app.module('${e.module}').${e.key}.useCases,`,
]
	.map((line) => `    ${line}`)
	.join('\n')}
  },
`;
}

function handWritten(input: WayInInput): string[] {
	const taken = new Map<string, string>(Object.keys(ENTITY_TOOLS).map((name) => [name, 'one of the entity tools']));
	return input.handWritten.flatMap((list) =>
		list.offered.map(({ index, command, name }) => {
			if (!TOOL_NAME.test(name)) {
				throw new Error(`[codegen] mcp: command '${command}' names the tool '${name}'; write lowercase letters, digits and underscores, starting with a letter (64 at most)`);
			}
			const other = taken.get(name);
			if (other !== undefined) throw new Error(`[codegen] mcp: command '${command}' names the tool '${name}', which is ${other}; give it another name`);
			taken.set(name, `command '${command}'`);
			return `  { tool: '${name}', command: expectCommand('${command}', ${list.listConst}[${index}]), apis: (app) => ${list.apis} },\n`;
		}),
	);
}

export const mcpRenderer: WayInRenderer = {
	file(input) {
		const lists = input.handWritten.map((h) => h.listConst);
		const days = Object.entries(input.days);
		return `${input.banner}
/**
 * The MCP server (MCP-1): the entities exposed to MCP, what each holds and its commands, and the hand-written commands that
 * are tools of their own. The tools themselves are \`${input.runtimeImport}\`'s.
 */
import { mcpWayIn, type McpEntity, type McpHandWritten } from '${input.runtimeImport}';
${input.entities.length > 0 || lists.length > 0 ? `import { expectCommand } from '${input.commandRuntimeImport}';\n` : ''}import type { DayMap } from '${input.daysImport}';
import { inputJsonSchema } from '${input.openApiImport}';
import { MAX_PAGE_SIZE, MCP_DEFAULT_PAGE_SIZE } from '${input.paginationImport}';
import type { WayInHandler } from '${input.requesterImport}';
import { openapiConfig } from './app-config';
import ${lists.length > 0 ? `{ ${[...lists, 'type App'].join(', ')} }` : 'type { App }'} from '${input.commandsImport}';
${input.workspaceImport === null ? '' : `import { workspaceSource } from '${input.workspaceImport}';\n`}${input.entities.map((e) => `import { ${e.commandsConst} } from '${e.commandsImport}';\n`).join('')}
export const MCP_ENTITIES: Readonly<globalThis.Record<string, McpEntity<App>>> = {
${input.entities.map(entity).join('')}};

/** Commands someone wrote, each a tool under the name it gives itself. */
export const MCP_COMMANDS: readonly McpHandWritten<App>[] = [
${handWritten(input).join('')}];

/** Where a result holds a day with no time, per table: it is sent as \`2027-03-12\`, not as a moment. */
const DAYS: DayMap = {
${days.map(([table, { days: names, relations }]) => `  ${table}: { days: ${strings(names)}, relations: {${Object.entries(relations).map(([key, to]) => ` ${key}: '${to}'`).join(',')}${Object.keys(relations).length > 0 ? ' ' : ''}} },\n`).join('')}};

/** The server as \`createApp\` mounts it, which says who each request is from. */
export function mcpHandler(app: App): WayInHandler {
  return mcpWayIn(
    {
      entities: MCP_ENTITIES,
      handWritten: MCP_COMMANDS,
      days: DAYS,
      pageSize: { default: MCP_DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      server: { name: openapiConfig.title, version: openapiConfig.version },
${input.workspaceImport === null ? '' : '      workspace: workspaceSource.instead,\n'}      jsonSchema: (schema) => inputJsonSchema(schema, 'draft-2020-12'),
    },
    app,
  );
}
`;
	},
};
