/**
 * `description:` on an entity and a field (MCP-1): what the YAML takes, and that it reaches each request and response
 * body's schema, where OpenAPI and MCP read it.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import ts from 'typescript';
import { z } from 'zod';

import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { requestSchema } from '../../../runtime/http/request';
import { inputJsonSchema, OpenApiRegistry } from '../../../runtime/shared/openapi';
import { deriveFieldFacts } from '../../derived/columns/fields';
import { DESCRIPTION_EMPTY, DESCRIPTION_MAX_LENGTH, DESCRIPTION_TOO_LONG, descriptionOf } from '../../schema/description';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { withEntities } from '../backend/_entity-lookup';

const declared = (entity: unknown, field: unknown) => ({
  entity: { name: 'project', plural: 'projects', ...(entity === undefined ? {} : { description: entity }) },
  fields: { title: { type: 'string', required: true, ...(field === undefined ? {} : { description: field }) } },
});

describe('what the YAML takes', () => {
  const messages = (definition: unknown) => {
    const read = EntityDefinitionSchema.safeParse(definition);
    return read.success ? [] : read.error.issues.map((i) => [i.path.join('.'), i.message]);
  };

  it('is a sentence or two on an entity and on a field, and neither is needed', () => {
    expect(messages(declared('A piece of work.', 'What people call it.'))).toEqual([]);
    expect(messages(declared(undefined, undefined))).toEqual([]);
  });

  it('is refused empty or over the length, saying what to write', () => {
    expect(messages(declared('  ', undefined))).toEqual([['entity.description', DESCRIPTION_EMPTY]]);
    expect(messages(declared(undefined, 'x'.repeat(DESCRIPTION_MAX_LENGTH + 1)))).toEqual([['fields.title.description', DESCRIPTION_TOO_LONG]]);
  });

  it('is read on one line however it is folded, and a missing one is null, never made up', () => {
    expect(descriptionOf({ description: 'A piece of work\n  with an end.\n' })).toBe('A piece of work with an end.');
    expect([descriptionOf({}), descriptionOf(null), descriptionOf(undefined), descriptionOf({ description: ' \n' })]).toEqual([null, null, null, null]);
    const facts = deriveFieldFacts({ title: { type: 'string', description: ' What people\ncall it. ' }, due_on: { type: 'date' } }, 'project', null);
    expect(facts.map((f) => f.description)).toEqual(['What people call it.', null]);
  });
});

/** Words that would end a string, a template or a comment if they were printed carelessly, and the same on one line. */
const HOSTILE = `It's a "thing", \`\${1}\` */ /* of <%= 1 %>\nkinds <% throw 1 %> \\`;
const ON_ONE_LINE = HOSTILE.replace('\n', ' ');

/** A generated module, run: what it imports is given, and anything that isn't code any more throws. */
function run(text: string, modules: Record<string, unknown>): Record<string, unknown> {
  const { outputText, diagnostics } = ts.transpileModule(text, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  expect((diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '))).toEqual([]);
  const exports: Record<string, unknown> = {};
  new Function('require', 'exports', outputText)((name: string) => modules[name], exports);
  return exports;
}

describe('where it is printed', () => {
  const body = (file: string): string => {
    const source = readFileSync(resolve(import.meta.dir, '../../../templates/entity/new/backend/dto', file), 'utf8');
    return source.slice(source.indexOf('\n---\n') + 5);
  };
  it('arrives as it was written, whatever is in it, in every body the OpenAPI document has', async () => {
    const hostile = {
      entity: { name: 'widget', plural: 'widgets', description: HOSTILE },
      fields: {
        title: { type: 'string', required: true, description: HOSTILE },
        urgent: { type: 'boolean', nullable: false, default: false, description: HOSTILE },
        account_id: { type: 'uuid', required: true, foreign_key: 'accounts.id', description: HOSTILE },
      },
      relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
      behaviors: [],
    };
    const locals = buildBackendLocals(hostile, withEntities());
    const render = (file: string) => ejs.render(body(file), locals, {});
    const create = run(render('create.ejs.t'), { zod: { z }, [locals.requestImport as string]: { requestSchema } });
    const update = run(render('update.ejs.t'), { zod: { z }, './create-widget.dto': create });
    const output = run(render('output.ejs.t'), { zod: { z } });
    const registry = new OpenApiRegistry();
    const bodies = { CreateWidgetSchema: create, UpdateWidgetSchema: update, WidgetOutputSchema: output };
    for (const [name, from] of Object.entries(bodies)) registry.registerSchema(name, from[name] as z.ZodType);
    const { schemas } = (await registry.build({ title: 't', version: '1' })).components as { schemas: Record<string, { description: string; properties: Record<string, { description: string }> }> };
    for (const name of Object.keys(bodies)) {
      const { description, properties } = schemas[name]!;
      expect([name, description, properties.title!.description, properties.urgent!.description]).toEqual([name, ON_ONE_LINE, ON_ONE_LINE, ON_ONE_LINE]);
      expect(properties.accountId!.description.startsWith(ON_ONE_LINE)).toBe(true);
    }
  });

  const definition = (words: boolean) => ({
    entity: { name: 'task', plural: 'tasks', ...(words ? { description: "A step of a project's work." } : {}) },
    fields: {
      title: { type: 'string', required: true, ...(words ? { description: 'What to do.' } : {}) },
      stage: { type: 'enum', choices: ['open', 'done'], nullable: false, default: 'open', ...(words ? { description: 'How far along it is.' } : {}) },
      urgent: { type: 'boolean', nullable: false, default: false, ...(words ? { description: 'Whether it can wait.' } : {}) },
      account_id: { type: 'uuid', required: true, foreign_key: 'accounts.id', ...(words ? { description: 'Who it is for.' } : {}) },
    },
    relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
    behaviors: [],
  });
  const rendered = (file: string, words = true): string =>
    ejs.render(body(file), buildBackendLocals(definition(words), withEntities()), {});

  it("ends each field's chain, and names the entity beside the body's example", () => {
    const create = rendered('create.ejs.t');
    expect(create).toMatch(/title: z\.string\(\).*\.describe\('What to do\.'\),/);
    expect(create).toMatch(/stage: z\.enum.*\.describe\('How far along it is\.'\),/);
    expect(create).toMatch(/accountId: z\.guid\(\)\.meta\(\{ description: 'Who it is for\. /);
    expect(create).toContain(", description: 'A step of a project\\'s work.' });");
    // The defaulted field an update restates without its default keeps its words.
    expect(rendered('update.ejs.t')).toMatch(/urgent: z\.boolean\(\)\.optional\(\)\.describe\('Whether it can wait\.'\),/);
    const output = rendered('output.ejs.t');
    for (const words of ['What to do.', 'How far along it is.', 'Who it is for.']) expect(output).toContain(`.describe('${words}')`);
  });

  it('prints nothing for an entity that says nothing', () => {
    for (const file of ['create.ejs.t', 'update.ejs.t', 'output.ejs.t']) {
      expect(rendered(file, false)).not.toContain('.describe(');
      expect(rendered(file, false)).toMatch(/\.meta\(\{ example: .*\} \}\);/);
    }
  });

  it('is in the JSON Schema both OpenAPI and MCP are given, through a partial update too', () => {
    const Create = z.object({ title: z.string().max(40).describe('What to do.') });
    const Update = Create.partial().extend({ id: z.guid() });
    for (const schema of [Create, Update]) {
      for (const target of ['openapi-3.0', 'draft-2020-12'] as const) {
        expect((inputJsonSchema(schema, target)['properties'] as { title: { description?: string } }).title.description).toBe('What to do.');
      }
    }
  });
});
