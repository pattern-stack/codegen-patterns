/**
 * The MCP view of the commands (MCP-1, ADR-051): the only code that knows MCP. Six tools read and change every entity
 * exposed to MCP, with the entity as a parameter, and each call runs one command. A hand-written command that names an MCP
 * tool is a tool of its own. A tool checks no permission and filters no row: the service and the repository do. What a
 * command refuses is answered with that refusal; the only refusals worded here are about a tool's own parameters.
 *
 * - **Nothing is dropped in silence.** A filter, a sort, an include or a value the entity does not have is refused, naming
 *   what it has: a client that sent a misspelt filter and got every row would believe them.
 * - **The detail is asked for.** `describe_entities` says what each entity holds, from the generated tables and each
 *   command's own input schema, so what it says is what a call accepts.
 * - **Who is asking** is resolved once per request, before anything runs, by the step every way in shares (WAYS-1). A
 *   request it refuses is answered as REST answers it, status and body.
 * - **The words here are read by a model,** so they are part of the product: a golden holds them.
 */
import { createMcpHandler, ProtocolError, ProtocolErrorCode, Server, type CallToolResult, type Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { done, refuse, type Command, type Outcome, type Refusal } from '@pattern-stack/wiring/commands';
import type { CustomFieldDescription } from './base-classes/custom-fields';
import { enterRequest } from './base-classes/tenant-context';
import { attempt, invalidInput, invokeCommand } from './commands';
import { logCrash } from './database-steps';
import { pageWithDays, withDays, type DayMap } from './days';
import { customFieldIn } from './http/query-fields';
import { createLogger } from './logger';
import { WORKSPACE_REQUIRED, type WayInHandler } from './requester';

const logger = createLogger('mcp');

// ── What a generated app hands over ──────────────────────────────────────────

/** The kinds of command a tool runs, as the derivation names them. */
export type McpCommandKind = 'find_by_id' | 'find_by_id_with_fields' | 'list' | 'search' | 'create' | 'update' | 'delete';

/**
 * The kinds no tool runs, each with the reason. A kind in neither this nor `McpCommandKind` does not compile
 * (`src/emitters/ways-in/mcp.ts`).
 */
export const NOT_OFFERED = {
  list_with_fields: 'it takes no input and has no pages, so it would answer with the whole table',
  custom_fields: 'describe_entities runs it, and says what it answers among the rest of the entity',
} as const;

/** A command with its types erased, and its schema's kept: what a tool needs of one. */
type AnyCommand = Command<unknown, unknown, unknown> & { readonly input: z.ZodType };

/** What a field holds, in the words `describe_entities` uses. */
export type McpFieldType = 'id' | 'text' | 'integer' | 'decimal' | 'boolean' | 'date' | 'datetime' | 'json' | 'choice';

export interface McpField {
  readonly name: string;
  readonly type: McpFieldType;
  /** What it means, when the YAML says (`description:`). */
  readonly about?: string;
  readonly one_of?: readonly string[];
  /** The lowest and the highest number it takes, where the YAML says (`min:`, `max:`). */
  readonly min?: number;
  readonly max?: number;
  /** It holds a list of them. */
  readonly list?: true;
  readonly may_be_empty?: true;
  /** The entity whose id it holds. */
  readonly points_at?: string;
}

/** A related record a read returns inside a record without being asked: an entity it refers to, or its parts. */
export interface McpRelated {
  /** The name it has in the record. */
  readonly name: string;
  readonly entity: string;
  /** The fields it has there, or `all`: every field of that entity. */
  readonly fields: readonly string[] | 'all';
  readonly may_be_empty?: true;
  /** It is a list of them. */
  readonly list?: true;
  /** What comes inside each one of them in turn. */
  readonly comes_with?: readonly McpRelated[];
}

/** A list of parts an entity's create takes, saved with it (PART-4). */
export interface McpParts {
  /** The body's key: the owner's name for its parts. */
  readonly name: string;
  /** The part, an entity of its own here. */
  readonly entity: string;
  readonly at_most: number;
}

/** One entity exposed to MCP: what it is, and its commands by kind. */
export interface McpEntity<App> {
  /** What it is, when the YAML says (`description:`). */
  readonly about?: string;
  /** The entity it is a part of, the one it is a kind of, and its own kinds: exposed ones only. */
  readonly part_of?: string;
  readonly kind_of?: string;
  readonly kinds?: readonly string[];
  /** What it holds: every field `get_record` returns. */
  readonly fields: readonly McpField[];
  /** The ones `find_records` returns, where that isn't all of them (its summary shape). */
  readonly found_fields?: readonly string[];
  /** A kind's fields that are its base's: a search of the kind can't be sorted by one. */
  readonly base_fields?: readonly string[];
  /** The one field `query` looks in, where the entity can be searched by text. */
  readonly query_field?: string;
  /** The related records each read returns unasked. A read with nothing of the kind has no entry. */
  readonly comes_with?: Readonly<Partial<Record<McpCommandKind, readonly McpRelated[]>>>;
  /** The lists of parts its create takes. An update takes none. */
  readonly takes_parts?: readonly McpParts[];
  /** What each read may include, from the compiled allowlist. */
  readonly includes: Readonly<Partial<Record<McpCommandKind, readonly string[]>>>;
  /** Its table, as the days map names it. */
  readonly table: string;
  readonly operations: Readonly<Partial<Record<McpCommandKind | keyof typeof NOT_OFFERED, AnyCommand>>>;
  /** What its commands run on, in the composed app. */
  readonly apis: (app: App) => unknown;
}

/** A hand-written command offered as a tool of its own, under the name its `expose.mcp` gives. */
export interface McpHandWritten<App> {
  readonly tool: string;
  readonly command: AnyCommand;
  readonly apis: (app: App) => unknown;
}

export interface McpApp<App> {
  readonly entities: Readonly<Record<string, McpEntity<App>>>;
  readonly handWritten: readonly McpHandWritten<App>[];
  /** Where a result holds a day with no time (`runtime/days.ts`). */
  readonly days: DayMap;
  /** How many records a page holds when a client does not say, and at most: the app's own (`runtime/http/pagination.ts`). */
  readonly pageSize: { readonly default: number; readonly max: number };
  /** What the server calls itself: the project's `openapi.title` and `openapi.version`. */
  readonly server: { readonly name: string; readonly version: string };
  /** How a request names the workspace it acts in, with identity (its workspace source's own words). */
  readonly workspace?: string;
  /** A command's input as JSON Schema: the OpenAPI registry's own conversion, so both documents say the same. */
  readonly jsonSchema: (schema: z.ZodType) => Readonly<Record<string, unknown>>;
}

// ── An entity, ready to be called ────────────────────────────────────────────

type Json = Readonly<Record<string, unknown>>;
type Properties = Readonly<Record<string, Json>>;

const properties = (schema: Json): Properties => (schema['properties'] ?? {}) as Properties;
const list = (names: readonly string[]): string => (names.length > 0 ? names.join(', ') : 'none');

/** What the app's list and search answer with, of what a tool reads (`Page`, `runtime/http/pagination.ts`). */
interface FoundPage {
  readonly items: readonly unknown[];
  readonly total: number;
  readonly page: number;
  readonly pageCount: number;
}

/** Every string a schema takes, rewritten: the ones inside its `anyOf` (a field that may be null) and its items too. */
function eachString(schema: Json, write: (string: Json) => Json): Json {
  const inside = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(inside) : value !== null && typeof value === 'object' ? eachString(value as Json, write) : value;
  const read: Json = { ...schema, ...(schema['anyOf'] ? { anyOf: inside(schema['anyOf']) } : {}), ...(schema['items'] ? { items: inside(schema['items']) } : {}) };
  return read['type'] === 'string' ? write(read) : read;
}

/**
 * An input's property as an MCP client is told it: the command's own schema, less what is said elsewhere or can't be said
 * here. What the field means is in `fields`. A key says whose id it is, never the REST route its OpenAPI description names,
 * and nothing when that entity is not one this client has; a choice that names such a kind is left out. A format says what its
 * long pattern does.
 */
function told(property: Json, field: McpField): Json {
  const { description: _said, ...own } = property;
  const written = eachString(own, ({ pattern, ...string }) => ({
    ...string,
    ...(pattern === undefined || string['format'] !== undefined ? {} : { pattern }),
    ...(Array.isArray(string['enum']) && field.one_of ? { enum: string['enum'].filter((value) => field.one_of!.includes(value as string)) } : {}),
  }));
  return field.points_at === undefined ? written : { description: `The id of one ${field.points_at}. find_records lists them.`, ...written };
}

/** A day with no time is written as a day: a body's schema reads one into a moment, and is converted to say so. */
const asDay = (property: Json): Json => eachString(property, (string) => ({ ...string, format: 'date' }));

/** The choices a property takes, one or a list of them, and whether it may be empty; null for one that is no choice. */
function choicesOf(property: Json): { readonly values: readonly string[]; readonly orNull: boolean } | null {
  const shapes = (property['anyOf'] as readonly Json[] | undefined) ?? [property];
  const values = shapes.map((shape) => shape['enum'] ?? (shape['items'] as Json | undefined)?.['enum']).find(Array.isArray) as readonly string[] | undefined;
  return values === undefined ? null : { values, orNull: shapes.some((shape) => shape['type'] === 'null') };
}

/** Properties as a client is told them, each by the field of its name; one that is no field is left as the command has it. */
function toldAll(props: Properties, entity: McpEntity<unknown>, kind: McpCommandKind): Properties {
  const fieldNamed = new Map(entity.fields.map((field) => [field.name, field]));
  return Object.fromEntries(
    Object.entries(props).map(([key, property]) => {
      const field = fieldNamed.get(key);
      if (field === undefined) return [key, property];
      return [key, told(WRITES.includes(kind) && field.type === 'date' ? asDay(property) : property, field)];
    }),
  );
}

/**
 * A list of parts as a client is told it: each row with the part's fields, told as the part's own are. The part's words and example
 * go: `describe_entities` says them of the part, and the owner's example has the list.
 */
function toldList(list: Json, { entity, at_most }: McpParts, part: McpEntity<unknown>, kind: McpCommandKind): Json {
  const { description: _about, example: _example, ...row } = list['items'] as Json;
  return {
    ...list,
    description: `Its ${entity} records, saved with it: all or nothing, at most ${at_most}. describe_entities says what each field means.`,
    items: { ...row, properties: toldAll(properties(row), part, kind) },
  };
}

/** The example's ids are placeholders, which the OpenAPI document says beside them and nothing says here. */
function withoutIds(example: Json, entity: McpEntity<unknown>): Json {
  const keys = entity.fields.filter((field) => field.type === 'id').map((field) => field.name);
  return Object.fromEntries(Object.entries(example).filter(([name]) => !keys.includes(name)));
}

/** The commands whose input is a body: its fields are the record's own. */
const WRITES: readonly McpCommandKind[] = ['create', 'update'];

/**
 * How a date is written in a create or an update. A body's schema guesses at any other text (`03/04/2027` by the server's
 * clock, `1` as a day in 2001) and reads `null` as 1970. This table goes when the body's schema refuses those itself.
 */
const WRITTEN: Readonly<Partial<Record<McpFieldType, { readonly as: string; readonly accepts: (value: unknown) => boolean }>>> = {
  date: { as: 'a day, as 2027-03-12', accepts: (value) => z.iso.date().safeParse(value).success },
  datetime: { as: 'a moment with its offset, as 2027-03-12T09:30:00Z', accepts: (value) => z.iso.datetime({ offset: true }).safeParse(value).success },
};

/**
 * An outcome as somebody behind a connection can use it. A request that names no workspace is told to name one, and no tool
 * can: whoever set the connection up says it once, for every call.
 */
function forConnection(mcp: McpApp<unknown>, outcome: Outcome<unknown>): Outcome<unknown> {
  if (outcome.ok || outcome.refusal.data?.['code'] !== WORKSPACE_REQUIRED) return outcome;
  const instead = `no tool names it, and one connection works in one workspace: where this connection is set up, ${mcp.workspace ?? 'name the workspace'}, then connect again`;
  return { ok: false, refusal: { ...outcome.refusal, detail: 'this needs a workspace, and this connection names none', instead } };
}

/**
 * The refusal for a value that is none of its property's choices, or a required choice left out, with the property, or null. The
 * command refuses both too, but its words list every choice, and one of them may name a kind this client does not have. The
 * choices are the ones this client is told of.
 */
function strangeChoice(of: string, input: Json, given: Json): { readonly name: string; readonly refusal: Refusal } | null {
  for (const [name, property] of Object.entries(properties(input))) {
    const choices = choicesOf(property);
    if (choices === null) continue;
    const use = `use one of: ${list(choices.values)}`;
    if (!Object.hasOwn(given, name)) {
      if ((input['required'] as readonly string[] | undefined)?.includes(name)) return { name, refusal: refuse('missing-choice', `${of} needs '${name}'`, use).refusal };
      continue;
    }
    const values = Array.isArray(given[name]) ? given[name] : [given[name]];
    const strange = values.find((value) => !choices.values.includes(value as string) && !(value === null && choices.orNull));
    if (strange !== undefined) return { name, refusal: refuse('no-such-choice', `'${name}' of ${of} can't be ${JSON.stringify(strange).slice(0, 80)}`, use).refusal };
  }
  return null;
}

/** The refusal for a name an entity does not have, or null when it has them all. */
function strangeName(of: string, what: string, given: readonly string[], known: readonly string[]): Refusal | null {
  const strange = given.filter((name) => !known.includes(name));
  if (strange.length === 0) return null;
  return refuse(`unknown-${what}`, `${of} has no ${what} '${strange.join("', '")}'`, `use only these: ${list(known)}`).refusal;
}

/** One entity as the tools call it. */
class Target {
  /** The tools that work on it, in the tools' order. */
  readonly tools: readonly string[];
  readonly filters: Properties;
  private readonly inputs: ReadonlyMap<McpCommandKind, Json>;

  constructor(
    readonly name: string,
    readonly entity: McpEntity<unknown>,
    private readonly app: unknown,
    private readonly mcp: McpApp<unknown>,
  ) {
    const fieldNamed = new Map(entity.fields.map((field) => [field.name, field]));
    const kinds = Object.values(MCP_TOOLS).flatMap((tool) => tool.runs);
    this.inputs = new Map(
      kinds.flatMap((kind) => {
        const command = entity.operations[kind];
        if (command === undefined) return [];
        const schema = mcp.jsonSchema(command.input);
        const fields: Record<string, Json> = { ...toldAll(properties(schema), entity, kind) };
        // A part is open to every way in its owner is, so it is an entity here.
        for (const parts of entity.takes_parts ?? []) {
          if (Object.hasOwn(fields, parts.name)) fields[parts.name] = toldList(fields[parts.name]!, parts, mcp.entities[parts.entity]!, kind);
        }
        return [[kind, { ...schema, properties: fields }] as const];
      }),
    );
    this.tools = Object.entries(MCP_TOOLS).flatMap(([name, tool]) => (tool.runs.some((kind) => this.has(kind)) ? [name] : []));
    // A search takes what the list takes (paging, sort), the text to find, and its filters.
    const paging = Object.keys(properties(this.inputs.get('list') ?? {}));
    this.filters = Object.fromEntries(
      Object.entries(properties(this.inputs.get('search') ?? {}))
        .filter(([filter]) => filter !== 'search' && !paging.includes(filter))
        // Empty text is refused, below.
        .map(([filter, schema]) => [filter, fieldNamed.get(filter)?.type === 'text' ? { ...schema, minLength: 1 } : schema]),
    );
  }

  has(kind: McpCommandKind): boolean {
    return this.inputs.has(kind);
  }

  /**
   * The refusal for an empty filter, or null: a client that sends one means there is no filter, and the command would look for
   * records whose text is empty.
   */
  emptyFilter(filters: Json): Refusal | null {
    const empty = Object.keys(filters).find((name) => filters[name] === '' || filters[name] === null);
    if (empty === undefined) return null;
    return refuse('empty-filter', `the filter '${empty}' of ${this.name} is empty`, 'give it a value, or leave the filter out').refusal;
  }

  /** `strangeChoice` of what was given to one of its commands. */
  noSuchChoice(kind: McpCommandKind, given: Json): Refusal | null {
    return strangeChoice(this.name, this.inputs.get(kind)!, given)?.refusal ?? null;
  }

  /**
   * The first refusal of a row in a create's lists of parts, its place as REST writes it (`lines.2.kind`), or null: a name its part
   * does not have, or a wrong choice. A list that is no array, or a row that is no object, is the command's to refuse.
   */
  wrongPart(values: Json): Refusal | null {
    for (const { name, entity } of this.entity.takes_parts ?? []) {
      const rows = values[name];
      if (!Array.isArray(rows)) continue;
      const row = properties(this.inputs.get('create')!)[name]!['items'] as Json;
      for (const [index, given] of rows.entries()) {
        if (given === null || typeof given !== 'object' || Array.isArray(given)) continue;
        const at = `${name}.${index}`;
        const strange = strangeName(entity, 'value', Object.keys(given), Object.keys(properties(row)));
        if (strange) return { ...strange, detail: `${at}: ${strange.detail}` };
        const choice = strangeChoice(entity, row, given as Json);
        if (choice) return { ...choice.refusal, detail: `${at}.${choice.name}: ${choice.refusal.detail}` };
      }
    }
    return null;
  }

  /** The refusal for a date in `values` that is not written as one, or null. `null` is one only where the field may be empty. */
  misreadDate(values: Json): Refusal | null {
    for (const { name, type, may_be_empty } of this.entity.fields) {
      const written = WRITTEN[type];
      if (written === undefined || !Object.hasOwn(values, name)) continue;
      const value = values[name];
      if ((value === null && may_be_empty) || written.accepts(value)) continue;
      return refuse('wrong-date', `'${name}' of ${this.name} can't be ${JSON.stringify(value).slice(0, 80)}`, `write ${written.as}${may_be_empty ? ', or null to leave it empty' : ''}`).refusal;
    }
    return null;
  }

  /** What `values` takes: the command's own input, without what the tool passes itself. */
  values(kind: 'create' | 'update'): Json {
    // The schema's own description is the entity's, which `about` has already said.
    const { properties: fields, required, description: _about, example, ...rest } = this.inputs.get(kind) as { properties: Properties; required?: readonly string[]; description?: string; example?: Json };
    const { id: _id, ...own } = fields;
    const needed = (required ?? []).filter((name) => name !== 'id');
    const shown = Object.entries(withoutIds(example ?? {}, this.entity));
    for (const { name, entity } of this.entity.takes_parts ?? []) {
      const at = shown.findIndex(([key]) => key === name);
      if (at >= 0) shown[at] = [name, (shown[at]![1] as readonly Json[]).map((row) => withoutIds(row, this.mcp.entities[entity]!))];
    }
    return {
      ...rest,
      properties: kind === 'update' ? own : fields,
      ...(needed.length > 0 ? { required: needed } : {}),
      ...(shown.length > 0 ? { example: Object.fromEntries(shown) } : {}),
    };
  }

  /** `strangeName` against what the entity has. */
  unknown(what: string, given: readonly string[], known: readonly string[]): Refusal | null {
    return strangeName(this.name, what, given, known);
  }

  /** The refusal for a tool this entity has nothing for, or null. */
  missing(tool: McpToolName): Refusal | null {
    if (MCP_TOOLS[tool].runs.some((kind) => this.has(kind))) return null;
    return refuse('no-such-operation', `${tool} does not work on ${this.name}`, `${this.name} takes: ${list(this.tools)}`).refusal;
  }

  /** Runs one of its commands, as every way in does. */
  async run(kind: McpCommandKind | keyof typeof NOT_OFFERED, input: Json): Promise<Outcome<unknown>> {
    return forConnection(this.mcp, await invokeCommand(this.entity.operations[kind]!, this.entity.apis(this.app), input, {}));
  }

  /** A record as it is sent: a day with no time as `2027-03-12`. */
  record(row: unknown): Json {
    return { record: withDays(this.mcp.days, this.entity.table, row) };
  }

  records(page: unknown): Json {
    const { items, total, page: at, pageCount } = pageWithDays(this.mcp.days, this.entity.table, page) as FoundPage;
    return { records: items, total, page: at, pages: pageCount, next_page: at < pageCount ? at + 1 : null };
  }
}

// ── The tools ────────────────────────────────────────────────────────────────

/** What a client is told about a tool, so it knows when to ask its user first. */
interface Hints {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  /** Whether it reaches beyond the app's own data. Left out where it isn't known (a hand-written command). */
  readonly openWorldHint?: boolean;
}

const READS: Hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export interface McpTool {
  readonly title: string;
  readonly description: string;
  readonly hints: Hints;
  /** The kinds of command it may run, the one it prefers first. Empty: it reads the tables above and runs nothing. */
  readonly runs: readonly McpCommandKind[];
  /** Its parameters, over the names of the exposed entities. */
  readonly input: (entity: z.ZodType<string>, pageSize: McpApp<unknown>['pageSize']) => z.ZodObject;
  readonly call: (args: never, targets: ReadonlyMap<string, Target>) => Promise<Outcome<Json>>;
}

/** A tool, its `call` typed by its own parameters. */
const tool = <S extends z.ZodRawShape>(
  row: Omit<McpTool, 'input' | 'call'> & {
    readonly input: (entity: z.ZodType<string>, pageSize: McpApp<unknown>['pageSize']) => z.ZodObject<S>;
    readonly call: (args: z.output<z.ZodObject<S>>, targets: ReadonlyMap<string, Target>) => Promise<Outcome<Json>>;
  },
): McpTool => row as unknown as McpTool;

const refused = (refusal: Refusal): Outcome<never> => ({ ok: false, refusal });

/** An outcome with its result put as the tool answers it. */
const answered = (outcome: Outcome<unknown>, as: (result: unknown) => Json): Outcome<Json> => (outcome.ok ? done(as(outcome.result)) : outcome);

const ID = z.string().describe("The record's id.");
const VALUES = z.record(z.string(), z.unknown());
const INCLUDE = z.array(z.string()).optional();

export type McpToolName = 'describe_entities' | 'get_record' | 'find_records' | 'create_record' | 'update_record' | 'delete_record';

/** What reads one record: with its custom fields where the entity has them. */
const READS_ONE: readonly McpCommandKind[] = ['find_by_id_with_fields', 'find_by_id'];
const readsOne = (at: Target): McpCommandKind => READS_ONE.find((kind) => at.has(kind))!;

/** The tools, one row each, in the order a client lists them. */
export const MCP_TOOLS: Readonly<Record<McpToolName, McpTool>> = {
  describe_entities: tool({
    title: 'Describe the data',
    description:
      'What this app holds. With no entity: every entity you can use, and the tools that work on each. With one: its fields, its custom fields where people can add some, its filters, what a read can include, and what values takes to create or update it. Call it before you write, and whenever you are not sure of a name.',
    hints: READS,
    runs: [],
    input: (entity) => z.strictObject({ entity: entity.optional().describe('One entity, for its details. Leave it out to list them all.') }),
    call: async ({ entity }, targets) => done(entity === undefined ? { entities: [...targets.values()].map(overview) } : { ...details(targets.get(entity)!), ...(await customFields(targets.get(entity)!)) }),
  }),
  get_record: tool({
    title: 'Get a record',
    description: 'One record by its id, with all of its fields. Related records may come inside it (comes_with in describe_entities): take their ids from there.',
    hints: READS,
    runs: READS_ONE,
    input: (entity) =>
      z.strictObject({ entity, id: ID, include: INCLUDE.describe('Related records to add, or to get in full where a record has only some of their fields, by the names describe_entities lists for get_record.') }),
    call: async ({ entity, id, include = [] }, targets) => {
      const at = targets.get(entity)!;
      const kind = readsOne(at);
      const strange = at.unknown('include', include, at.entity.includes[kind] ?? []);
      if (strange) return refused(strange);
      return answered(await at.run(kind, { id, ...(include.length > 0 ? { include: include.join(',') } : {}) }), (row) => at.record(row));
    },
  }),
  find_records: tool({
    title: 'Find records',
    description:
      'A page of records: the ones that match filters and query, or all of them when you give neither. total is how many there are, and next_page is the page to ask for next, or null when this is the last. A record here may have only some of its fields: describe_entities says which, and get_record returns them all. Related records may come inside each one (comes_with in describe_entities): take their ids from there.',
    hints: READS,
    runs: ['list', 'search'],
    input: (entity, pageSize) =>
      z.strictObject({
        entity,
        filters: VALUES.optional().describe('Exact values to match, by the names describe_entities lists as filters. Every one must match.'),
        query: z.string().min(1).optional().describe("Text to find in the one field describe_entities gives as query_field. It is matched as one piece; capitals don't matter; % stands for any text and _ for any one character. Leave it out where there is no query_field."),
        sort_by: z.string().optional().describe('A field to sort by, by the name describe_entities lists. Records where that field is empty come first in desc order and last in asc. A custom field is fields.<key>: records without it come last in both.'),
        sort_order: z.enum(['asc', 'desc']).optional().describe('Which way sort_by goes: desc when you leave it out.'),
        page: z.number().int().min(1).optional().describe('The page to get, from 1.'),
        page_size: z.number().int().min(1).max(pageSize.max).default(pageSize.default).describe('How many records in a page.'),
        include: INCLUDE.describe('Related records to add, or to get in full where a record has only some of their fields, by the names describe_entities lists for find_records. Not together with filters or query.'),
      }),
    call: async ({ entity, filters = {}, query, sort_by, sort_order, page, page_size, include = [] }, targets) => {
      const at = targets.get(entity)!;
      if (sort_order !== undefined && sort_by === undefined) {
        return refused(refuse('sort-order-alone', 'sort_order says which way sort_by goes, and there is no sort_by', 'give sort_by too, or leave sort_order out').refusal);
      }
      const names = at.entity.fields.map((field) => field.name);
      // The keys of custom fields are the workspace's own, so the command knows them and this doesn't.
      const custom = at.entity.operations.custom_fields !== undefined;
      const byCustomField = custom && sort_by !== undefined && customFieldIn(sort_by) !== null;
      const sort = at.unknown('field', sort_by === undefined || byCustomField ? [] : [sort_by], custom ? [...names, 'fields.<key>'] : names);
      if (sort) return refused(sort);
      const given = Object.keys(filters);
      const paging = { page, pageSize: page_size, sort_by, sort_order };
      if (given.length === 0 && query === undefined) {
        if (!at.has('list')) return refused(refuse('no-such-operation', `${at.name} can't be listed`, 'give filters or a query').refusal);
        const strange = at.unknown('include', include, at.entity.includes.list ?? []);
        if (strange) return refused(strange);
        const rows = await at.run('list', { ...paging, ...(include.length > 0 ? { include: include.join(',') } : {}) });
        return answered(rows, (found) => at.records(found));
      }
      if (!at.has('search')) return refused(refuse('no-search', `${at.name} takes no filters and no query`, 'leave both out to page through all of its records').refusal);
      if (query !== undefined && at.entity.query_field === undefined) {
        return refused(refuse('no-search', `${at.name} can't be searched by text`, `leave query out and use its filters: ${list(Object.keys(at.filters))}`).refusal);
      }
      const strange = at.unknown('filter', given, Object.keys(at.filters));
      if (strange) return refused(strange);
      const wrong = at.emptyFilter(filters) ?? at.noSuchChoice('search', filters);
      if (wrong) return refused(wrong);
      const ofBase = at.entity.base_fields ?? [];
      if (sort_by !== undefined && ofBase.includes(sort_by)) {
        const own = names.filter((name) => !ofBase.includes(name));
        return refused(refuse('sort-with-search', `${at.name} can't be sorted by '${sort_by}' together with filters or query`, `sort by one of these, or leave filters and query out: ${list(own)}`).refusal);
      }
      if (include.length > 0) {
        return refused(refuse('include-with-search', 'include does not work together with filters or query', 'leave include out, then get_record the ones you need with it').refusal);
      }
      const rows = await at.run('search', { ...filters, ...paging, ...(query === undefined ? {} : { search: query }) });
      return answered(rows, (found) => at.records(found));
    },
  }),
  create_record: tool({
    title: 'Create a record',
    description: 'Add one record. Calling it twice adds two.',
    hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    runs: ['create'],
    input: (entity) => z.strictObject({ entity, values: VALUES.describe('Its fields, as describe_entities lists them for create_record.') }),
    call: async ({ entity, values }, targets) => {
      const at = targets.get(entity)!;
      const strange = at.unknown('value', Object.keys(values), Object.keys(properties(at.values('create')))) ?? at.noSuchChoice('create', values) ?? at.wrongPart(values) ?? at.misreadDate(values);
      if (strange) return refused(strange);
      return answered(await at.run('create', values), (row) => at.record(row));
    },
  }),
  update_record: tool({
    title: 'Update a record',
    description: 'Change one record. The fields you leave out stay as they are; the old values of the ones you give are gone.',
    hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    runs: ['update'],
    input: (entity) =>
      z.strictObject({ entity, id: ID, values: VALUES.describe('Only the fields to change, as describe_entities lists them for update_record.') }),
    call: async ({ entity, id, values }, targets) => {
      const at = targets.get(entity)!;
      if (Object.keys(values).length === 0) return refused(refuse('nothing-to-change', 'values is empty', 'give the fields to change').refusal);
      const strange = at.unknown('value', Object.keys(values), Object.keys(properties(at.values('update')))) ?? at.noSuchChoice('update', values) ?? at.misreadDate(values);
      if (strange) return refused(strange);
      return answered(await at.run('update', { ...values, id }), (row) => at.record(row));
    },
  }),
  delete_record: tool({
    title: 'Delete a record',
    description: 'Remove one record. No tool here brings it back.',
    hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    runs: ['delete'],
    input: (entity) => z.strictObject({ entity, id: ID }),
    // What holds once it is gone. A row that wasn't there is the command's own refusal, not found (LAYER-3).
    call: async ({ entity, id }, targets) =>
      answered(await targets.get(entity)!.run('delete', { id }), () => ({ id, now: `there is no ${entity} with this id that you can see` })),
  }),
};

/** An entity in the list of them. */
function overview({ name, entity: { about, part_of, kind_of, kinds }, tools }: Target): Json {
  return {
    entity: name,
    ...(about === undefined ? {} : { about }),
    ...(part_of === undefined ? {} : { part_of }),
    ...(kind_of === undefined ? {} : { kind_of }),
    ...(kinds === undefined ? {} : { kinds, note: 'Ask for the kind itself to get all of its fields.' }),
    tools,
  };
}

/** What a page never has, for an entity whose people add fields of their own to it. */
const CUSTOM_FIELDS = 'its custom fields: get_record has them, under fields';

/** The related records a read returns unasked, where there are any. */
const comesWith = ({ entity }: Target, kind: McpCommandKind): Json => {
  const related = entity.comes_with?.[kind];
  return related === undefined ? {} : { comes_with: related };
};

/** What each tool takes, for one entity. */
const TAKES: { readonly [T in Exclude<McpToolName, 'describe_entities'>]: (at: Target) => Json } = {
  get_record: (at) => ({ ...comesWith(at, readsOne(at)), include: at.entity.includes[readsOne(at)] ?? [] }),
  find_records: (at) => ({ returns: at.entity.found_fields ?? 'every field listed above', ...(at.has('find_by_id_with_fields') ? { without: CUSTOM_FIELDS } : {}), ...comesWith(at, 'list'), filters: at.filters, ...(at.entity.query_field === undefined ? {} : { query_field: at.entity.query_field }), include: at.entity.includes.list ?? [] }),
  create_record: (at) => ({ values: at.values('create'), ...(at.entity.takes_parts === undefined ? {} : { takes_parts: at.entity.takes_parts }) }),
  update_record: (at) => ({ values: at.values('update') }),
  delete_record: () => ({}),
};

/** One entity in full. */
function details(at: Target): Json {
  const { tools, ...what } = overview(at) as Json & { tools: readonly (keyof typeof TAKES)[] };
  return { ...what, fields: at.entity.fields, tools: Object.fromEntries(tools.map((name) => [name, TAKES[name](at)])) };
}

/** An option is named by its key in a record, so its id says nothing here. */
const withoutOptionIds = ({ options, ...field }: CustomFieldDescription) => ({ ...field, ...(options && { options: options.map(({ id: _, ...option }) => option) }) });

/**
 * The fields people have added to the entity, for whoever asks: they differ by workspace, so the app is asked each time. One
 * who may not know them still gets the rest of the description, and is told why the list isn't there.
 */
async function customFields(at: Target): Promise<Json> {
  if (at.entity.operations.custom_fields === undefined) return {};
  const outcome = await at.run('custom_fields', {});
  if (!outcome.ok) return { custom_fields: [], custom_fields_not_shown: outcome.refusal.detail };
  return { custom_fields: (outcome.result as CustomFieldDescription[]).map(withoutOptionIds), custom_fields_note: 'A record has them inside fields, by key, and create_record and update_record take them there. A number is text, an option is its key, options is a list of keys. find_records matches them with filters: { fields: { <key>: value } }, where a list of keys finds the records that have all of them, at most 20 values in one search, each key in a list being one, and sorts by one with sort_by: fields.<key>, unless its type is options. To add an option, create the record that holds one, with the id of its field from here.' };
}

// ── The server ───────────────────────────────────────────────────────────────

const INSTRUCTIONS =
  "This app's data is a set of entities. Each tool takes the entity as a parameter. describe_entities says what they are, what fields they have and what each tool takes for them.";

/** An answer as MCP carries it: the data, and the same as text for a client that reads only that. */
const result = (data: Json, isError = false): CallToolResult => {
  const text = JSON.stringify(data);
  return { content: [{ type: 'text', text }], structuredContent: JSON.parse(text) as Record<string, unknown>, ...(isError ? { isError } : {}) };
};

/** A refusal as an answer: why, what to do instead, and the fields at fault. */
function refusalResult({ reason, detail, instead, data }: Refusal): CallToolResult {
  return result({ reason, detail, instead, ...(data?.['issues'] ? { issues: data['issues'] } : {}), ...(data?.['fields'] ? { fields: data['fields'] } : {}) }, true);
}

/** One tool as it is listed and called. */
export interface ListedTool {
  readonly listed: Tool;
  readonly call: (args: unknown) => Promise<Outcome<Json>>;
}

/** A tool's parameters, checked: a name it does not have is refused by its own strict schema. */
function parsed<T>(schema: z.ZodType<T>, args: unknown): Outcome<T> {
  const read = schema.safeParse(args);
  return read.success ? done(read.data) : refused(invalidInput(read.error.issues));
}

function entityTools(mcp: McpApp<unknown>, app: unknown): (readonly [string, ListedTool])[] {
  const targets = new Map(Object.entries(mcp.entities).map(([name, entity]) => [name, new Target(name, entity, app, mcp)]));
  const names = [...targets.keys()];
  if (names.length === 0) return [];
  const anEntity = z.enum(names).describe('Which entity. describe_entities lists them.');
  return (Object.entries(MCP_TOOLS) as [McpToolName, McpTool][])
    // A tool nothing exposed has an operation for is not listed.
    .filter(([, { runs }]) => runs.length === 0 || [...targets.values()].some((at) => runs.some((kind) => at.has(kind))))
    .map(([name, { title, description, hints, input, call }]) => {
      const schema = input(anEntity, mcp.pageSize);
      return [
        name,
        {
          listed: { name, title, description, inputSchema: mcp.jsonSchema(schema) as Tool['inputSchema'], annotations: { ...hints } },
          call: async (args: unknown) => {
            const entity = (args as { entity?: unknown } | null)?.entity;
            if (typeof entity === 'string') {
              const at = targets.get(entity);
              if (at === undefined) return refused(refuse('unknown-entity', `there is no entity '${entity}'`, `use one of: ${list(names)}`).refusal);
              const missing = name === 'describe_entities' ? null : at.missing(name);
              if (missing) return refused(missing);
            }
            const checked = parsed(schema, args);
            return checked.ok ? call(checked.result as never, targets) : checked;
          },
        },
      ] as const;
    });
}

/**
 * The keys of a value that its schema would drop in silence, each by its path (`owner.nmae`). A schema that takes any key has
 * none; of several shapes a value may have, the one that knows the most of it counts.
 */
function strangers(schema: Json, value: unknown, root: Json, at = ''): string[] {
  const ref = schema['$ref'];
  if (typeof ref === 'string') {
    const target = ref === '#' ? root : ((root['$defs'] ?? {}) as Properties)[ref.replace('#/$defs/', '')];
    return target === undefined ? [] : strangers(target, value, root, at);
  }
  const shapes = (schema['anyOf'] ?? schema['oneOf']) as readonly Json[] | undefined;
  if (shapes) return shapes.map((shape) => strangers(shape, value, root, at)).sort((a, b) => a.length - b.length)[0] ?? [];
  if (Array.isArray(value)) {
    const items = schema['items'] as Json | undefined;
    return items === undefined ? [] : value.flatMap((item, index) => strangers(items, item, root, `${at}[${index}]`));
  }
  if (value === null || typeof value !== 'object' || schema['properties'] === undefined) return [];
  const known = properties(schema);
  const open = schema['additionalProperties'] !== undefined && schema['additionalProperties'] !== false;
  return Object.entries(value).flatMap(([key, inner]) => {
    const path = at === '' ? key : `${at}.${key}`;
    if (Object.hasOwn(known, key)) return strangers(known[key]!, inner, root, path);
    return open ? [] : [path];
  });
}

/** A hand-written command as a tool: its name, its words and its input are its own. */
function handWrittenTool(mcp: McpApp<unknown>, app: unknown, { tool: name, command, apis }: McpHandWritten<unknown>): readonly [string, ListedTool] {
  const inputSchema = mcp.jsonSchema(command.input);
  // MCP's own client refuses the whole list of tools over one whose parameters are not an object.
  if (inputSchema['type'] !== 'object') throw new Error(`mcp: the tool '${name}' is the command '${command.name}', whose input is not one object with named fields`);
  return [
    name,
    {
      listed: {
        name,
        description: `${command.summary}.`,
        inputSchema: inputSchema as Tool['inputSchema'],
        annotations: {
          readOnlyHint: command.effect === 'read',
          idempotentHint: command.effect !== 'side-effect',
          // A write that does not say is taken to destroy something, so a client asks its user first.
          destructiveHint: command.effect !== 'read' && command.destructive !== false,
        },
      },
      call: async (args) => {
        const strange = strangers(inputSchema, args, inputSchema);
        if (strange.length > 0) {
          return refused(refuse('unknown-parameter', `${name} takes no '${strange.join("', '")}'`, `use only what its input schema lists: ${list(Object.keys(properties(inputSchema)))}`).refusal);
        }
        return answered(forConnection(mcp, await invokeCommand(command, apis(app), args, {})), (value) => ({ result: value ?? null }));
      },
    },
  ];
}

/** Every tool of an app, by name: the entities' that something exposed has a use for, then the hand-written ones. */
export function mcpTools<App>(mcp: McpApp<App>, app: App): ReadonlyMap<string, ListedTool> {
  const erased = mcp as unknown as McpApp<unknown>;
  return new Map([...entityTools(erased, app), ...erased.handWritten.map((command) => handWrittenTool(erased, app, command))]);
}

/** Calls a tool. A refusal is an error the agent can act on; a crash is logged, and says only that it failed. */
export async function callTool(tools: ReadonlyMap<string, ListedTool>, name: string, args: unknown): Promise<CallToolResult> {
  const called = tools.get(name);
  if (called === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `There is no tool '${name}'. The tools are: ${list([...tools.keys()])}.`);
  try {
    const outcome = await called.call(args ?? {});
    return outcome.ok ? result(outcome.result) : refusalResult(outcome.refusal);
  } catch (crash: unknown) {
    logCrash(logger, name, crash);
    const reads = called.listed.annotations?.readOnlyHint === true;
    const instead = reads ? 'try once more; if it fails again, whoever runs the app can see why in its log' : 'read the data again before you try again: part of the change may have been made';
    return result({ reason: 'failed', detail: 'the app failed while it ran this', instead }, true);
  }
}

/**
 * The app's MCP server as a way in the HTTP layer mounts: no session, and each request answered by itself. That
 * layer hands it who is asking (`who`): a refusal is answered as REST answers it, and a look-up that crashed throws, for the
 * layer to answer as it answers any crash.
 */
export function mcpWayIn<App>(mcp: McpApp<App>, app: App): WayInHandler {
  const tools = mcpTools(mcp, app);
  const listed = [...tools.values()].map((t) => t.listed);
  const handler = createMcpHandler(
    () => {
      const server = new Server(mcp.server, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
      server.setRequestHandler('tools/list', async () => ({ tools: listed }));
      server.setRequestHandler('tools/call', async ({ params }) => callTool(tools, params.name, params.arguments));
      return server;
    },
    { onerror: (err) => logger.warn(`a request was refused: ${err.message}`) },
  );
  return async (request, _endpoint, who) => {
    const asking = await attempt(who);
    if (!asking.ok) return Response.json(asking.refusal.data, { status: asking.refusal.data!['statusCode'] as number });
    return enterRequest(asking.result, () => handler.fetch(request));
  };
}
