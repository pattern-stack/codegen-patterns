/**
 * What the log says of a crash, on Nest and on Hono (RETRY-1, "The log"): the database's reason, and nowhere a value the
 * caller sent. A real Postgres refuses, so the errors are the driver's own: a 23502, whose `detail` is the whole row, and
 * a 22P02, whose message repeats what could not be read. Both also with Drizzle's `paramsInErrors`, which writes the
 * values into the message and so into the stack.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { inspect } from 'node:util';

import { Controller, Module, Param, Post, Query } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { Pool } from 'pg';

import { useNestFallbacks } from '../../../runtime/http/hono';
import { consoleLoggerFactory, getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';
import { KnownErrorsModule } from '../../../runtime/nest-error-filter';
import { scaffoldDatabaseUrl } from '../harness-env';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

const people = pgTable('crash_log_people', { id: uuid('id').primaryKey(), name: text('name') });

/** Values a person sent, as words no other line has. */
const SENT = 'Zebra Quokka';

let pool: Pool;
/** The second client's errors carry the parameters. */
let clients: Record<'plain' | 'params', ReturnType<typeof drizzle>>;
let supertest: any;
let nest: any;
let hono: Hono;
let factory: ReturnType<typeof getLoggerFactory>;
/** Every argument of every error line, as deep as a console would print it. */
const logged: string[] = [];
const note = (...args: unknown[]) => void logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 10 }))).join(' '));
const silent = () => {};

/** The two writes that crash: each takes the marked words as a value. */
const WRITES = {
  '23502': (client: keyof typeof clients) => clients[client].execute(sql`INSERT INTO crash_log_people (name) VALUES (${SENT})`),
  '22P02': (client: keyof typeof clients) => clients[client].insert(people).values({ id: SENT, name: SENT }),
} as const;

const REASONS = {
  '23502': 'null value in column "id" of relation "crash_log_people" violates not-null constraint (23502, crash_log_people.id)',
  '22P02': 'invalid input syntax for type uuid: "…" (22P02)',
} as const;

@Controller('crash')
class CrashController {
  @Post(':code/:client')
  async crash(@Param('code') code: keyof typeof WRITES, @Param('client') client: keyof typeof clients, @Query('who') _who: string) {
    await WRITES[code](client);
  }
}

@Module({ imports: [KnownErrorsModule], controllers: [CrashController] })
class CrashModule {}

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
  clients = { plain: drizzle({ client: pool }), params: drizzle({ client: pool, paramsInErrors: true }) };
  await clients.plain.execute(sql`CREATE TABLE IF NOT EXISTS crash_log_people (id uuid PRIMARY KEY, name text)`);

  const { Test } = await import('@nestjs/testing');
  nest = (await Test.createTestingModule({ imports: [CrashModule] }).compile()).createNestApplication({
    logger: { log: silent, warn: silent, debug: silent, verbose: silent, error: note },
  });
  await nest.init();
  supertest = (await import('supertest')).default;

  factory = getLoggerFactory();
  setLoggerFactory(() => ({ debug: silent, log: silent, warn: silent, error: note }));
  hono = new Hono();
  useNestFallbacks(hono);
  hono.post('/crash/:code/:client', async (c) => {
    await WRITES[c.req.param('code') as keyof typeof WRITES](c.req.param('client') as keyof typeof clients);
    return c.json({});
  });
});

beforeEach(() => void (logged.length = 0));

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  setLoggerFactory(factory ?? consoleLoggerFactory);
  await nest?.close();
  await clients.plain.execute(sql`DROP TABLE IF EXISTS crash_log_people`);
  await pool.end();
});

const TARGETS = {
  nest: (path: string) => supertest(nest.getHttpServer()).post(path).then((res: any) => [res.status, res.body]),
  hono: async (path: string) => {
    const res = await hono.request(path, { method: 'POST' });
    return [res.status, await res.json()];
  },
} as const;

d('the log of a crash', () => {
  for (const [target, send] of Object.entries(TARGETS)) {
    for (const code of ['23502', '22P02'] as const) {
      for (const client of ['plain', 'params'] as const) {
        test(`${target}, ${code}, ${client === 'params' ? 'with paramsInErrors' : 'as generated'}: one line with the cause and no value`, async () => {
          const [status, body] = await send(`/crash/${code}/${client}?who=${encodeURIComponent(SENT)}`);
          expect([status, body]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
          expect(logged).toHaveLength(1);
          expect(logged[0]).toContain(`POST /crash/${code}/${client} crashed: error: ${REASONS[code]}\n    at `);
          expect(logged[0]).not.toContain('Zebra');
          expect(logged[0]).not.toContain('Quokka');
          expect(logged[0]).not.toContain('Failed query');
        });
      }
    }
  }
});
