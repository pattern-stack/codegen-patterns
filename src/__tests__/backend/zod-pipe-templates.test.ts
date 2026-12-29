/**
 * Template rendering tests for backend runtime Zod validation
 * on write routes (task #18).
 *
 * Generated controllers previously did `@Body() dto: CreateXDto` — the
 * DTO was a Zod-inferred TypeScript type, not a runtime validator. NestJS
 * passed the raw request body through unchanged, so `z.coerce.date()`
 * / `z.coerce.string()` / enum validation never fired. First hit: coord-A
 * A2 smoke test — `POST /opportunities` with `closeDate: "2026-09-30"`
 * crashed at the Drizzle column boundary with
 * `value.toISOString is not a function`.
 *
 * Fix: template emits
 *   @Body(new ZodValidationPipe(CreateXSchema)) dto: CreateXDto
 * and the consumer provides ZodValidationPipe in @shared/pipes/.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { z } from 'zod';
import * as requestSchemas from '../../../runtime/http/request';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';
import type { DefinitionSet } from '../derived/_inputs';
import { backendLocalsFor } from '../derived/_render';

const TEMPLATE_ROOT = resolve(
  import.meta.dir,
  '../../../templates/entity/new/backend',
);

function readTemplate(relPath: string): string {
  return readFileSync(resolve(TEMPLATE_ROOT, relPath), 'utf8');
}

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return source;
  return lines.slice(end + 1).join('\n');
}

function render(relPath: string, locals: Record<string, unknown>): string {
  return ejs.render(extractBody(readTemplate(relPath)), locals, { rmWhitespace: false });
}

const baseEntity = {
  entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
  fields: {
    email: { type: 'string', required: true },
  },
  relationships: {},
  behaviors: ['timestamps'],
};

describe('backend zod validation pipe — controller', () => {
  it('imports ZodValidationPipe + value-level schemas on write routes', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    expect(output).toContain("import { ZodValidationPipe } from '@shared/pipes/zod-validation.pipe';");
    expect(output).toContain(
      "import { CreateContactSchema } from './dto/create-contact.dto';",
    );
    expect(output).toContain(
      "import type { CreateContactDto } from './dto/create-contact.dto';",
    );
    expect(output).toContain(
      "import { UpdateContactSchema } from './dto/update-contact.dto';",
    );
    expect(output).toContain(
      "import type { UpdateContactDto } from './dto/update-contact.dto';",
    );
  });

  it('wraps @Body with ZodValidationPipe(schema) on POST + PATCH', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    expect(output).toContain('@Body(new ZodValidationPipe(CreateContactSchema)) dto: CreateContactDto');
    expect(output).toContain('@Body(new ZodValidationPipe(UpdateContactSchema)) dto: UpdateContactDto');

    // And confirm the bare `@Body()` shape is gone — that's the bug we're
    // fixing. Any residual `@Body() dto:` indicates a write route that
    // didn't get the pipe.
    expect(output).not.toMatch(/@Body\(\)\s+dto:/);
  });

  it('imports ZodValidationPipe even when generate.writes is false (list-query validation)', () => {
    const def = { ...baseEntity, generate: { writes: false } };
    const locals = buildBackendLocals(def, withEntities());
    const output = render('controller.ejs.t', locals);

    // pagination-by-default makes ZodValidationPipe unconditional: the @Get()
    // list route validates the ListQuery with it. Only the write-side schemas
    // drop out when writes are off.
    expect(output).toContain('ZodValidationPipe');
    expect(output).toContain('ListContactsQuerySchema');
    expect(output).not.toContain('CreateContactSchema');
    expect(output).not.toContain('UpdateContactSchema');
  });
});

/** The schema a generated DTO file declares, run: its imports are given by the names it asks for. */
function runDto(source: string, name: string, given: Record<string, unknown> = {}): z.ZodType {
  const asked = [...source.matchAll(/^import \{ ([^}]*) \} from/gm)].flatMap((m) => m[1]!.split(', '));
  const scope: Record<string, unknown> = { z, ...requestSchemas, ...given };
  const body = source.replace(/^import .*$/gm, '').replace(/^export type .*$/gm, '').replace(/^export /gm, '');
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(`${body}\nexport default ${name};`).replace('export default', 'return');
  for (const imported of asked) expect(scope, `imports '${imported}'`).toHaveProperty(imported);
  const names = ['z', ...asked.filter((n) => n !== 'z')];
  return new Function(...names, js)(...names.map((n) => scope[n])) as z.ZodType;
}

/** The names a file imports from the request module. */
const requestNames = (source: string): string[] =>
  /import \{ ([^}]*) \} from '@shared\/http\/request';/.exec(source)?.[1]!.split(', ') ?? [];

const times = {
  ...baseEntity,
  fields: {
    email: { type: 'string', required: true },
    opens_at: { type: 'datetime', required: true },
    due_on: { type: 'date', required: true },
    closes_at: { type: 'datetime' },
    rings_at: { type: 'datetime', timezone: false },
  },
};

describe('a create and an update take each time type by its own rule, and import what they print', () => {
  const locals = buildBackendLocals(times, withEntities());
  const create = render('dto/create.ejs.t', locals);
  const update = render('dto/update.ejs.t', locals);
  const createSchema = runDto(create, 'CreateContactSchema');
  const updateSchema = runDto(update, 'UpdateContactSchema', { CreateContactSchema: createSchema });
  const good = { email: 'a@b.c', opensAt: '2027-03-12T09:30:00+01:00', dueOn: '2027-03-12' };

  it('a create imports the four it prints, once each, sorted', () => {
    expect(requestNames(create)).toEqual(['requestDay', 'requestMoment', 'requestSchema', 'requestWallClock']);
  });

  it('an update that prints no chain of its own imports none', () => {
    expect(requestNames(update)).toEqual([]);
  });

  it('a day is its text; a moment names its zone; a time on a wall has none; a required one is never null', () => {
    expect(createSchema.parse(good)).toMatchObject({ opensAt: new Date('2027-03-12T08:30:00.000Z'), dueOn: '2027-03-12' });
    expect(createSchema.parse({ ...good, ringsAt: '2027-03-12T09:30', closesAt: null })).toMatchObject({
      ringsAt: new Date('2027-03-12T09:30:00.000Z'),
      closesAt: null,
    });
    for (const bad of [
      { opensAt: null },
      { dueOn: null },
      { dueOn: '12/03/2027' },
      { dueOn: '2027-02-30' },
      { dueOn: '2027-03-12T00:00:00Z' },
      { opensAt: '2027-03-12T09:30:00' },
      { opensAt: '2027-03-12' },
      { closesAt: 1772236800000 },
      { ringsAt: '2027-03-12T09:30:00+01:00' },
    ]) {
      expect(createSchema.safeParse({ ...good, ...bad }).success, JSON.stringify(bad)).toBe(false);
      expect(updateSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('a family child’s update prints its chains, so it imports them', () => {
    const set = {
      entities: [
        {
          entity: { name: 'note', plural: 'notes' },
          discriminator: 'kind',
          fields: { kind: { type: 'enum', choices: ['alarm'], required: true }, seen_at: { type: 'datetime' } },
        },
        { entity: { name: 'alarm', plural: 'alarms' }, inherits: 'note', fields: { rings_at: { type: 'datetime', timezone: false } } },
      ],
      junctions: [],
    } as unknown as DefinitionSet;
    const child = backendLocalsFor(set, 'alarm') as unknown as Record<string, unknown>;
    expect(requestNames(render('dto/create.ejs.t', child))).toEqual(['requestWallClock']);
    expect(requestNames(render('dto/update.ejs.t', child))).toEqual(['requestWallClock']);
  });
});
