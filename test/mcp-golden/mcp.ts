// @generated
/**
 * The MCP server (MCP-1): the entities exposed to MCP, what each holds and its commands, and the hand-written commands that
 * are tools of their own. The tools themselves are `@shared/mcp`'s.
 */
import { mcpWayIn, type McpEntity, type McpHandWritten } from '@shared/mcp';
import { expectCommand } from '@shared/commands';
import type { DayMap } from '@shared/days';
import { inputJsonSchema } from '@shared/openapi';
import { MAX_PAGE_SIZE, MCP_DEFAULT_PAGE_SIZE } from '@shared/http/pagination';
import type { RequesterPort, WayInHandler } from '@shared/requester';
import { openapiConfig } from './app-config';
import type { App } from './commands';
import { documentCommands } from '../modules/documents/document.commands';
import { invoiceCommands } from '../modules/invoices/invoice.commands';
import { letterCommands } from '../modules/letters/letter.commands';
import { lineCommands } from '../modules/lines/line.commands';
import { memoCommands } from '../modules/memos/memo.commands';
import { projectCommands } from '../modules/work/projects/project.commands';
import { readingCommands } from '../modules/readings/reading.commands';
import { taskCommands } from '../modules/work/tasks/task.commands';

export const MCP_ENTITIES: Readonly<globalThis.Record<string, McpEntity<App>>> = {
  document: {
    kinds: ['letter', 'memo'],
    fields: [
      { name: 'id', type: 'id' },
      { name: 'kind', type: 'choice', one_of: ['memo', 'letter'] },
      { name: 'signedOn', type: 'date', may_be_empty: true },
    ],
    includes: {},
    table: 'documents',
    operations: {
      find_by_id: expectCommand('document find', documentCommands[0]),
      list: expectCommand('document list', documentCommands[1]),
      update: expectCommand('document update', documentCommands[2]),
      delete: expectCommand('document delete', documentCommands[3]),
    },
    apis: (app) => app.module('entities').document.useCases,
  },
  invoice: {
    fields: [
      { name: 'id', type: 'id' },
      { name: 'title', type: 'text' },
    ],
    comes_with: {
      find_by_id: [
        { name: 'lines', entity: 'line', fields: 'all', list: true },
      ],
    },
    includes: {},
    table: 'invoices',
    operations: {
      find_by_id: expectCommand('invoice find', invoiceCommands[0]),
      list: expectCommand('invoice list', invoiceCommands[1]),
      create: expectCommand('invoice create', invoiceCommands[2]),
      update: expectCommand('invoice update', invoiceCommands[3]),
      delete: expectCommand('invoice delete', invoiceCommands[4]),
    },
    apis: (app) => app.module('entities').invoice.useCases,
  },
  letter: {
    kind_of: 'document',
    fields: [
      { name: 'id', type: 'id' },
      { name: 'kind', type: 'choice', one_of: ['letter'] },
      { name: 'title', type: 'text' },
      { name: 'signedOn', type: 'date', may_be_empty: true },
    ],
    base_fields: ['signedOn'],
    includes: {},
    table: 'letters',
    operations: {
      find_by_id: expectCommand('letter find', letterCommands[0]),
      list: expectCommand('letter list', letterCommands[1]),
      create: expectCommand('letter create', letterCommands[2]),
      update: expectCommand('letter update', letterCommands[3]),
      delete: expectCommand('letter delete', letterCommands[4]),
    },
    apis: (app) => app.module('entities').letter.useCases,
  },
  line: {
    part_of: 'invoice',
    fields: [
      { name: 'id', type: 'id' },
      { name: 'invoiceId', type: 'id', points_at: 'invoice' },
      { name: 'title', type: 'text' },
    ],
    comes_with: {
      find_by_id: [
        { name: 'invoice', entity: 'invoice', fields: ['id'] },
      ],
      list: [
        { name: 'invoice', entity: 'invoice', fields: ['id'] },
      ],
    },
    includes: {},
    table: 'lines',
    operations: {
      find_by_id: expectCommand('line find', lineCommands[0]),
      list: expectCommand('line list', lineCommands[1]),
      create: expectCommand('line create', lineCommands[2]),
      update: expectCommand('line update', lineCommands[3]),
      delete: expectCommand('line delete', lineCommands[4]),
    },
    apis: (app) => app.module('entities').line.useCases,
  },
  memo: {
    kind_of: 'document',
    fields: [
      { name: 'id', type: 'id' },
      { name: 'kind', type: 'choice', one_of: ['memo'] },
      { name: 'title', type: 'text' },
      { name: 'signedOn', type: 'date', may_be_empty: true },
    ],
    base_fields: ['signedOn'],
    includes: {},
    table: 'memos',
    operations: {
      find_by_id: expectCommand('memo find', memoCommands[0]),
      list: expectCommand('memo list', memoCommands[1]),
      create: expectCommand('memo create', memoCommands[2]),
      update: expectCommand('memo update', memoCommands[3]),
      delete: expectCommand('memo delete', memoCommands[4]),
    },
    apis: (app) => app.module('entities').memo.useCases,
  },
  project: {
    fields: [
      { name: 'id', type: 'id' },
      { name: 'vaultId', type: 'id' },
      { name: 'title', type: 'text' },
      { name: 'dueOn', type: 'date', may_be_empty: true },
      { name: 'stage', type: 'choice', one_of: ['open', 'done'] },
      { name: 'tags', type: 'text', list: true, may_be_empty: true },
      { name: 'createdAt', type: 'datetime' },
      { name: 'updatedAt', type: 'datetime' },
      { name: 'deletedAt', type: 'datetime', may_be_empty: true },
    ],
    query_field: 'title',
    includes: { find_by_id: ['tasks', 'tasks.project'], list: ['tasks'] },
    table: 'projects',
    operations: {
      find_by_id: expectCommand('project find', projectCommands[0]),
      list: expectCommand('project list', projectCommands[1]),
      create: expectCommand('project create', projectCommands[2]),
      update: expectCommand('project update', projectCommands[3]),
      delete: expectCommand('project delete', projectCommands[4]),
      search: expectCommand('project search', projectCommands[5]),
    },
    apis: (app) => app.module('work').project.useCases,
  },
  reading: {
    fields: [
      { name: 'id', type: 'id' },
      { name: 'title', type: 'text' },
    ],
    includes: {},
    table: 'readings',
    operations: {
      find_by_id: expectCommand('reading find', readingCommands[0]),
      list: expectCommand('reading list', readingCommands[1]),
    },
    apis: (app) => app.module('entities').reading.useCases,
  },
  task: {
    fields: [
      { name: 'id', type: 'id' },
      { name: 'projectId', type: 'id', points_at: 'project' },
      { name: 'title', type: 'text' },
    ],
    comes_with: {
      find_by_id: [
        { name: 'project', entity: 'project', fields: ['id'], may_be_empty: true },
      ],
      list: [
        { name: 'project', entity: 'project', fields: ['id'], may_be_empty: true },
      ],
    },
    includes: {},
    table: 'tasks',
    operations: {
      find_by_id: expectCommand('task find', taskCommands[0]),
      list: expectCommand('task list', taskCommands[1]),
      create: expectCommand('task create', taskCommands[2]),
      update: expectCommand('task update', taskCommands[3]),
      delete: expectCommand('task delete', taskCommands[4]),
    },
    apis: (app) => app.module('work').task.useCases,
  },
};

/** Commands someone wrote, each a tool under the name it gives itself. */
export const MCP_COMMANDS: readonly McpHandWritten<App>[] = [
];

/** Where a result holds a day with no time, per table: it is sent as `2027-03-12`, not as a moment. */
const DAYS: DayMap = {
  documents: { days: ['signedOn'], relations: { letter: 'letters', memo: 'memos' } },
  letters: { days: ['signedOn'], relations: { document: 'documents' } },
  memos: { days: ['signedOn'], relations: { document: 'documents' } },
  projects: { days: ['dueOn'], relations: { tasks: 'tasks' } },
  tasks: { days: [], relations: { project: 'projects' } },
};

/** The server as `createApp` mounts it. `requester` says who each request is from; null where nothing depends on it. */
export function mcpHandler(app: App, requester: RequesterPort | null): WayInHandler {
  return mcpWayIn(
    {
      entities: MCP_ENTITIES,
      handWritten: MCP_COMMANDS,
      days: DAYS,
      pageSize: { default: MCP_DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      server: { name: openapiConfig.title, version: openapiConfig.version },
      jsonSchema: (schema) => inputJsonSchema(schema, 'draft-2020-12'),
    },
    app,
    requester,
    app.system('access'),
  );
}
