/**
 * The place in an error (PART-4): what a row of a list throws is answered about that row, by `knownErrorAnswer`, and so
 * the same by every reader of it: Nest's filter, a command's refusal, Hono's routes, tRPC and MCP.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { defineCommand } from '@pattern-stack/wiring/commands';
import { Hono } from 'hono';
import { z } from 'zod';

import { createGrantResolver } from '../../../runtime/access/grant-resolver';
import { attempt, refusalOf } from '../../../runtime/commands';
import { eachAt, placeOf } from '../../../runtime/each-at';
import { BadRequestError, ConflictError, saysNonRetryable, ForbiddenError } from '../../../runtime/errors';
import { GivenUpError } from '../../../runtime/given-up';
import { runRouted, useNestFallbacks } from '../../../runtime/http/hono';
import { MAX_PAGE_SIZE, MCP_DEFAULT_PAGE_SIZE } from '../../../runtime/http/pagination';
import { knownErrorAnswer } from '../../../runtime/known-errors';
import { mcpWayIn, type McpApp } from '../../../runtime/mcp';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';
import type { RequesterPort } from '../../../runtime/requester';
import { inputJsonSchema } from '../../../runtime/shared/openapi';
import { mutation, router, trpcWayIn } from '../../../runtime/trpc';
import { InvalidInputError } from '../../../runtime/validation-error';
import { servedWayIn } from './_way-in';

const refusedKey = (constraint: string, detail: string) =>
  Object.assign(new Error('failed query'), { cause: { code: '23503', detail, constraint } });
/** The third row names no category. */
const noCategory = () => refusedKey('lines_category_id_fk', 'Key (category_id)=(c) is not present in table "categories".');

/** What saving three lines throws when the third throws `error`. */
async function third(error: unknown): Promise<unknown> {
  return eachAt('lines', [0, 1, 2], async (row) => {
    if (row === 2) throw error;
    return row;
  }).then(
    () => expect.unreachable(),
    (thrown: unknown) => thrown,
  );
}
const save = async () => {
  throw await third(noCategory());
};

const PLACED = {
  statusCode: 422,
  error: 'Unprocessable Entity',
  code: 'foreign_key_violation',
  fields: 'lines.2.categoryId',
  constraint: 'lines_category_id_fk',
  message: 'categoryId does not name an existing categories row (constraint lines_category_id_fk).',
};

describe('eachAt', () => {
  it('runs the rows one at a time, in order, and stops at the first that fails', async () => {
    const log: string[] = [];
    const saved = await eachAt('lines', [1, 2], async (row) => {
      log.push(`start ${row}`);
      await new Promise((done) => setTimeout(done, row === 1 ? 5 : 0));
      log.push(`end ${row}`);
      return row * 10;
    });
    expect([saved, log]).toEqual([[10, 20], ['start 1', 'end 1', 'start 2', 'end 2']]);
    log.length = 0;
    await eachAt('lines', [1, 2], async (row) => {
      log.push(`${row}`);
      throw new Error('no');
    }).catch(() => {});
    expect(log).toEqual(['1']);
  });

  it('throws on the very error the row threw, so its class and what it says of itself hold', async () => {
    const error = new ForbiddenError('no');
    const thrown = await third(error);
    expect(thrown).toBe(error);
    expect(saysNonRetryable(thrown)).toBe(true);
    expect(placeOf(thrown)).toBe('lines.2');
  });

  it('leaves an unknown error a crash, and what is no object as it was', async () => {
    const crash = new Error('the pool is gone');
    expect(knownErrorAnswer(await third(crash))).toBeNull();
    expect(await third('text')).toBe('text');
  });
});

describe('the answer about a row', () => {
  it('names no row when Postgres gave the whole transaction up (RETRY-1)', async () => {
    const answer = knownErrorAnswer(await third(new GivenUpError(0, Object.assign(new Error('deadlock detected'), { code: '40P01' }))));
    expect(answer?.key).toBe('try_again');
    expect(answer?.detail).not.toContain('lines');
    expect(Object.keys(answer!.body)).toEqual(['statusCode', 'error', 'code', 'message']);
  });

  it('puts the place in front of each of the fields', async () => {
    const both = refusedKey('u', '');
    Object.assign(both.cause as object, { code: '23505', detail: 'Key (a_id, b_id)=(1, 2) already exists.' });
    expect(knownErrorAnswer(await third(both))!.body).toMatchObject({ fields: 'lines.2.aId,lines.2.bId' });
  });

  it("puts it in front of each issue's path", async () => {
    const issues = new InvalidInputError([
      { path: ['fields', 'colour'], code: 'custom', message: 'no' },
      { path: [], code: 'custom', message: 'none' },
    ]);
    const answer = knownErrorAnswer(await third(issues))!;
    expect(answer.body).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Validation failed',
      issues: [
        { path: 'lines.2.fields.colour', code: 'custom', message: 'no' },
        { path: 'lines.2', code: 'custom', message: 'none' },
      ],
    });
    expect(answer.detail).toBe('lines.2: Validation failed');
  });

  it('gives a body that names no place the row as its fields', async () => {
    expect(knownErrorAnswer(await third(new ConflictError('twice')))!.body).toEqual({ message: 'twice', error: 'Conflict', statusCode: 409, fields: 'lines.2' } as never);
    expect(knownErrorAnswer(await third(new BadRequestError('no', { code: 'odd' })))!.body).toMatchObject({ code: 'odd', fields: 'lines.2' });
  });

  it('says nothing of a place for an error no row threw', () => {
    expect(knownErrorAnswer(noCategory())!.body).toMatchObject({ fields: 'categoryId' });
  });
});

const input = z.object({});
const command = defineCommand({
  name: 'receipt create',
  summary: 'Save a receipt',
  effect: 'side-effect' as const,
  input,
  run: () => attempt(save),
});
const access = createGrantResolver({ source: 'config', grants: { member: {} }, defaultRole: 'member' });
const signedIn: RequesterPort = { resolve: async () => ({ requester: { userId: 'ada' } }) };
const json = { method: 'POST', headers: { 'content-type': 'application/json' } };

describe('each reader answers the same', () => {
  it("a command's refusal", async () => {
    const refusal = refusalOf(await third(noCategory()))!;
    expect(refusal.data).toEqual(PLACED as never);
    expect(refusal.detail).toBe('lines.2: categoryId names no record that exists.');
  });

  it("Nest's filter", async () => {
    @Controller()
    class Throws {
      @Get('receipt')
      async receipt(): Promise<never> {
        return save();
      }
    }
    @Module({ imports: [KnownErrorsModule], controllers: [Throws] })
    class App {}
    const app = await NestFactory.create(App, { logger: false });
    await app.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${await app.getUrl()}/receipt`);
      expect([res.status, await res.json()]).toEqual([422, PLACED]);
    } finally {
      await app.close();
    }
  });

  it("Hono: a command's route, and a route that throws", async () => {
    const app = new Hono();
    app.post('/command', (c) => runRouted(c, command, undefined as never, { sent: {} }, 201));
    app.get('/thrown', () => save());
    useNestFallbacks(app);
    for (const res of [await app.request('/command', { method: 'POST' }), await app.request('/thrown')]) {
      expect([res.status, await res.json()]).toEqual([422, PLACED]);
    }
  });

  it('tRPC', async () => {
    const appRouter = router({ receipts: router({ create: mutation('receipt create', command, (app: null) => app) }) });
    const handler = servedWayIn(trpcWayIn(appRouter, null), { path: '/trpc', requester: signedIn, access });
    const res = await handler(new Request('http://app.test/trpc/receipts.create', { ...json, body: '{}' }));
    const { error } = (await res.json()) as { error: { message: string; data: { refusal: { body: unknown } } } };
    expect([res.status, error.data.refusal.body]).toEqual([422, PLACED]);
    expect(error.message).toBe('lines.2: categoryId names no record that exists.');
  });

  it('MCP', async () => {
    const APP: McpApp<null> = {
      entities: {},
      handWritten: [{ tool: 'save_receipt', command, apis: () => null }],
      days: {},
      pageSize: { default: MCP_DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      server: { name: 'Receipts', version: '1.0.0' },
      jsonSchema: (schema) => inputJsonSchema(schema, 'draft-2020-12'),
    };
    const handler = servedWayIn(mcpWayIn(APP, null), { path: '/mcp', requester: signedIn, access });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://app.test/mcp'), { fetch: (url, init) => handler(new Request(url, init)) }));
    const answered = await client.callTool({ name: 'save_receipt', arguments: {} });
    expect(answered.structuredContent).toMatchObject({ reason: 'foreign-key-violation', fields: PLACED.fields });
    expect((answered.structuredContent as { detail: string }).detail).toBe('lines.2: categoryId names no record that exists.');
  });
});
