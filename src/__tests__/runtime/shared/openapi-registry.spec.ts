/**
 * OpenApiRegistry unit tests (OPENAPI-1).
 *
 * Covers the six cases listed in docs/specs/OPENAPI-1.md §Tests: schema
 * round-trip, path registration, duplicate-schema error, empty-build,
 * lazy-import failure, and the pinned `openapi: 3.0.3` version.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { z } from 'zod';

import {
  OpenApiRegistry,
  DuplicateSchemaError,
} from '../../../../runtime/shared/openapi';
import { inputJsonSchema } from '../../../../runtime/shared/openapi/registry';
import { requestDay, requestMoment, requestWallClock } from '../../../../runtime/http/request';

describe('OpenApiRegistry', () => {
  let registry: OpenApiRegistry;

  beforeEach(() => {
    registry = new OpenApiRegistry();
  });

  it('round-trips a Zod object schema into an OpenAPI schema object', async () => {
    const User = z.object({
      id: z.string().uuid(),
      name: z.string(),
    });
    registry.registerSchema('User', User);

    const doc = await registry.build({ title: 'Test', version: '1.0.0' });
    const userSchema = doc.components.schemas.User as {
      type: string;
      properties: Record<string, { format?: string; type?: string }>;
      required?: string[];
    };

    expect(userSchema.type).toBe('object');
    expect(userSchema.properties.id.format).toBe('uuid');
    expect(userSchema.properties.name.type).toBe('string');
    expect(userSchema.required).toEqual(['id', 'name']);
  });

  it('registers path entries under paths.{path}.{method}', async () => {
    registry.registerPath('/users', 'get', {
      summary: 'List users',
      responses: { '200': { description: 'ok' } },
    });
    registry.registerPath('/users', 'post', {
      summary: 'Create user',
      responses: { '201': { description: 'created' } },
    });

    const doc = await registry.build({ title: 'Test', version: '1.0.0' });

    expect(doc.paths['/users']).toBeDefined();
    expect(doc.paths['/users'].get?.summary).toBe('List users');
    expect(doc.paths['/users'].post?.summary).toBe('Create user');
  });

  it('throws DuplicateSchemaError on second registerSchema with same name', () => {
    const schema = z.object({ id: z.string() });
    registry.registerSchema('User', schema);

    expect(() => registry.registerSchema('User', schema)).toThrow(DuplicateSchemaError);
  });

  it('build() with no registrations returns a valid OpenAPIObject containing only the auto-registered ErrorResponseDto', async () => {
    // OPENAPI-3 auto-registers `ErrorResponseDto` on construction so
    // generated controllers always have `$ref` targets for 4xx responses.
    const doc = await registry.build({ title: 'Empty', version: '0.0.1' });

    expect(doc.info.title).toBe('Empty');
    expect(doc.info.version).toBe('0.0.1');
    expect(doc.paths).toEqual({});
    expect(Object.keys(doc.components.schemas)).toEqual(['ErrorResponseDto']);
  });

  it('auto-registers ErrorResponseDto with the expected shape', async () => {
    const doc = await registry.build({ title: 'T', version: '1.0.0' });
    const err = doc.components.schemas.ErrorResponseDto as {
      type: string;
      properties: Record<string, { type?: string; oneOf?: unknown[] }>;
      required?: string[];
    };

    expect(err.type).toBe('object');
    // Zod `.int()` maps to OpenAPI's `integer` type (not `number`).
    expect(err.properties.statusCode.type).toBe('integer');
    expect(err.properties.error.type).toBe('string');
    expect(err.required).toEqual(['statusCode', 'message']);
  });

  it('pins openapi version to 3.0.3', async () => {
    const doc = await registry.build({ title: 'T', version: '1.0.0' });
    expect(doc.openapi).toBe('3.0.3');
  });

  it('propagates info.description into the document', async () => {
    const doc = await registry.build({
      title: 'T',
      version: '1.0.0',
      description: 'My API',
    });
    expect(doc.info.description).toBe('My API');
  });

  it('reset() clears registered schemas and paths but re-seeds ErrorResponseDto', async () => {
    registry.registerSchema('User', z.object({ id: z.string() }));
    registry.registerPath('/users', 'get', { summary: 'List' });

    registry.reset();

    const doc = await registry.build({ title: 'T', version: '1.0.0' });
    expect(Object.keys(doc.components.schemas)).toEqual(['ErrorResponseDto']);
    expect(doc.paths).toEqual({});
  });
});

describe('a day in an answer', () => {
  it('is `format: date`, as in a body, with no pattern', () => {
    const row = z.object({ day: z.iso.date(), days: z.array(z.iso.date().nullable()) });
    expect(inputJsonSchema(row, 'openapi-3.0').properties).toEqual({
      day: { type: 'string', format: 'date' },
      days: { type: 'array', items: { type: 'string', format: 'date', nullable: true } },
    });
  });
});

describe('the document shows one form of each time type', () => {
  const FORMS = [
    ['day', requestDay, { type: 'string', format: 'date' }],
    ['moment', requestMoment, { type: 'string', format: 'date-time' }],
    ['wallClock', requestWallClock, { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?Z?)?$' }],
  ] as const;

  for (const [name, schema, form] of FORMS) {
    const body = z.object({
      required: schema,
      nullable: schema.nullable(),
      optional: schema.nullable().optional(),
      described: schema.describe('When it is due.'),
      both: schema.nullable().describe('When it ran out.'),
      refined: schema.refine(() => true),
    });
    const properties = (target: 'openapi-3.0' | 'draft-2020-12') =>
      (inputJsonSchema(body, target) as { properties: Record<string, unknown> }).properties;

    it(`${name}, in the OpenAPI document`, () => {
      expect(properties('openapi-3.0')).toEqual({
        required: form,
        nullable: { ...form, nullable: true },
        optional: { ...form, nullable: true },
        described: { ...form, description: 'When it is due.' },
        both: { ...form, nullable: true, description: 'When it ran out.' },
        refined: form,
      });
    });

    it(`${name}, in the dialect an MCP client reads`, () => {
      expect(properties('draft-2020-12')).toEqual({
        required: form,
        nullable: { anyOf: [form, { type: 'null' }] },
        optional: { anyOf: [form, { type: 'null' }] },
        described: { ...form, description: 'When it is due.' },
        both: { anyOf: [form, { type: 'null' }], description: 'When it ran out.' },
        refined: form,
      });
    });
  }

  it('the wall-clock pattern is what the schema takes', () => {
    const pattern = new RegExp((inputJsonSchema(requestWallClock, 'openapi-3.0') as { pattern: string }).pattern);
    for (const sent of ['2027-03-12T09:30', '2027-03-12T09:30:00', '2027-03-12T09:30:00.5', '2027-03-12T09:30:00Z', '2027-03-12T09:30Z', '2027-03-12T09:30:00+02:00']) {
      expect(pattern.test(sent), sent).toBe(requestWallClock.safeParse(sent).success);
    }
  });
});
