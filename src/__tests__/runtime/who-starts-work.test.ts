/**
 * The census of work nobody asked for (ACCESS-2b-1): each timer, socket, signal or notification listener, decorator Nest
 * calls and boot hook in the shipped code, and in what the generators print, is a row here, with the call that gives its
 * work an actor, or why it touches no entity. For the Nest code the generators print it is the only net: the tripwire
 * runs on the pattern-stack smoke.
 *
 * It knows the forms in `STARTS`. A bare loop (`for await`, or one that sleeps), a listener named by a constant
 * (`.on(CHANNEL, …)`) and `@OnWorkerEvent` are not among them, and are not seen.
 *
 * It holds that a row was written, not that the call is in the right place: that is each boundary's own spec, and the
 * tripwire's (`test/smoke/_actor-tripwire.ts`), which sees the statements.
 *
 * Requests have a census of their own below (ACCESS-2b-2): each file that answers one or runs before one does, and what says
 * who it is from; and the files that enter a requester themselves, which are the boundaries and nobody else.
 */
import { describe, expect, it } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { withNestNames } from '../_nest-names';

const ROOT = join(import.meta.dir, '../../..');

/** The code an app runs: the runtime, its starters, what each generator prints, and the jobs engine. */
const SHIPPED = [
  'runtime/**/*.ts',
  'examples/*/runtime/**/*.ts',
  'templates/**/*.{t,js,mjs}',
  'src/emitters/**/*.ts',
  'src/cli/shared/**/*.ts',
  'packages/jobs/src/**/*.ts',
];
const NOT_SHIPPED = /__tests__|\/testing\//;

/** What starts work with no caller. Each match's one group that took part is what it is called below. */
const STARTS = new RegExp(
  [
    String.raw`(?<![\w.])(?:globalThis\.)?(setTimeout|setInterval|setImmediate|queueMicrotask)(?=\()`,
    String.raw`\bprocess\.(nextTick)(?=\()`,
    // An aborted signal stops work, and starts none.
    String.raw`\.(?:on|once|addListener|addEventListener)\(['"\x60](?!abort['"])([\w:-]+)['"\x60]`,
    String.raw`@(OnEvent|Cron|Interval|Timeout|Process|Processor|MessagePattern|EventPattern|SubscribeMessage|WebSocketGateway)\b`,
    String.raw`\b(onModuleInit|onApplicationBootstrap)(?=\s*\()`,
    String.raw`\.(p?subscribe)(?=\()`,
    String.raw`\bnew (?:\w+\.)?(Worker|PgNotifyListener)(?=[<(])`,
    // A system's hook under pattern-stack wiring, as a property or as a method.
    String.raw`^\s*(start): (?:async )?\((?:\{[^)]*\}|\w+)\) =>`,
    String.raw`^\s*(?:async )?(start)(?=\(\{)`,
  ].join('|'),
  'gm',
);

function startsIn(source: string): string[] {
  return [...without(source).matchAll(STARTS)].map((m) => m.slice(1).find((group) => group !== undefined)!);
}

/** Where the actor of a file's work is set: the call, in this file or in the one it hands the work to. */
interface Acts {
  starts: string;
  sets: string;
  in?: string;
}
interface TouchesNoEntity {
  starts: string;
  because: string;
}

const CENSUS: Readonly<Record<string, Acts | TouchesNoEntity>> = {
  'runtime/base-classes/pool-errors.ts': { starts: 'acquire, error, error', because: 'writes a log line when a database connection is cut' },
  'runtime/subsystems/events/event-bus.drizzle-backend.ts': {
    starts: 'onApplicationBootstrap, PgNotifyListener, setTimeout',
    sets: 'this.access.runAs(eventActor(event)',
  },
  'runtime/subsystems/events/event-bus.redis-backend.ts': {
    starts: 'onModuleInit, message, error, subscribe',
    sets: 'this.access.runAs(eventActor(event)',
  },
  'runtime/subsystems/events/event-scheduler.ts': {
    starts: 'setInterval',
    because: "writes a scheduled event's row; what reacts to it is the bus's",
  },
  'runtime/subsystems/events/events.module.ts': { starts: 'onApplicationBootstrap', because: 'starts the scheduler' },
  'runtime/subsystems/events/pg-notify.ts': {
    starts: 'notification, error, setTimeout, setInterval, setTimeout',
    because: "wakes the event drain or the jobs loop, which are rows here, or tells the membership cache to forget an entry",
  },
  'runtime/subsystems/identity/requester-cache.postgres-backend.ts': {
    starts: 'PgNotifyListener',
    because: 'forgets a cached membership; the lookup that fills it is a caller\'s',
  },
  'runtime/subsystems/integration/run-lease.ts': {
    starts: 'setTimeout',
    because: "renews a run's lease, a row of the run log",
  },
  'runtime/subsystems/bridge/bridge-outbox-drain-hook.ts': {
    starts: 'onApplicationBootstrap',
    because: 'checks that every trigger names a registered job',
  },
  'runtime/subsystems/cache/cache.memory-backend.ts': { starts: 'setTimeout', because: 'drops a cached value' },
  'runtime/subsystems/cache/cache.drizzle-backend.ts': { starts: 'onModuleInit, setInterval', because: "deletes expired rows of the cache's own table" },
  'runtime/subsystems/observability/reporters/bridge-metrics.reporter.ts': {
    starts: 'onModuleInit, setInterval',
    because: "counts rows of the bridge's own table",
  },
  'runtime/nest-database-steps.ts': {
    starts: 'onApplicationBootstrap',
    because: "asks the database's own catalog what is missing, and logs it: no entity's row is read",
  },
  'runtime/nest-access.module.ts': { starts: 'close', because: 'says in the log that the sign-in failed for a request that has ended' },
  'runtime/sync/feed-fields.ts': { starts: 'setTimeout', because: "lets the next of the callers' own requests go ahead: each reads as whoever it is from" },
  'runtime/sync/feed-server.ts': { starts: 'close', because: "tells a feed's request that its caller hung up" },
  'runtime/sync/gateway.ts': { starts: 'setTimeout, setTimeout', because: "ends a caller's own request that Electric leaves without an answer, or asks Electric the same once more: what may be read was worked out when the request came" },
  'runtime/sync/nest.ts': { starts: 'close, drain', because: "goes on writing a feed's answer to its caller, or stops: what it writes was asked of Electric by the caller's own request" },
  'templates/broadcast/new/bridge-listener.ejs.t': { starts: 'OnEvent', because: "sends the event's fields to a channel" },
  'templates/broadcast/new/channel.ejs.t': { starts: 'subscribe', because: "registers a channel's handler" },
  'templates/broadcast/new/websocket-backend.ejs.t': {
    starts: 'WebSocketGateway, onModuleInit, SubscribeMessage, SubscribeMessage',
    // Whoever the socket's handshake is from (BCAST-1), with their grants (ACCESS-2b-2).
    sets: 'this.access.runAs(requester, () => this.channelAccess.mayJoin(requester, channel))',
  },
  'templates/subsystem/jobs/worker.ejs.t': { starts: 'setTimeout, SIGTERM, SIGINT', because: 'stops the process' },
  'src/emitters/http/index.ts': { starts: 'setTimeout, SIGINT, SIGTERM, error', because: 'stops the process' },
  'src/cli/shared/init-scaffold.ts': { starts: 'SIGINT, SIGTERM', because: 'stops the process' },
  'src/emitters/frontend/emit-custom-fields.ts': { starts: 'setTimeout', because: "runs in the browser: spreads the pages that open a feed anew after the workspace's fields changed" },
  'src/cli/shared/project-database.ts': { starts: 'error', because: "keeps a cut connection from ending the command, which a person runs" },
  'src/emitters/frontend/emit-live.ts': { starts: 'setTimeout, setTimeout, setTimeout, setTimeout, setTimeout, setTimeout', because: 'runs in the browser: a feed waits before it asks once more, for a sign-in, for its turn or for the network, and says so and asks anew when a question has no answer; a live list pauses between two requests' },
  'src/emitters/frontend/emit-session-holders.ts': {
    starts: 'subscribe, subscribe',
    because: "runs in the browser: looks through a REST collection's rows as the page's requests are answered, and keeps the list of a query client's writes, to reset them when the session changes",
  },
  'src/emitters/composition/emit-composition.ts': {
    starts: 'start, start, start, start',
    because:
      "the membership cache, the bus and its scheduler, and the jobs engine: each loop is a row here. The fourth asks the database's catalog what is missing, as `nest-database-steps.ts` does",
  },
  'packages/jobs/src/adapters/in-process-executor.ts': {
    starts: 'setInterval, setTimeout, setTimeout, setTimeout',
    sets: 'access.runAs(systemActor(target.tenantId)',
    in: 'runtime/subsystems/jobs/tenant-run-scope.ts',
  },
  'packages/jobs/src/bullmq/run-chunk-job.ts': { starts: 'setInterval', because: "renews the chunk's lease in the engine's own table" },
  'packages/jobs/src/nest/lifecycle.ts': { starts: 'onApplicationBootstrap', because: 'starts the executor, a row here' },
  'packages/jobs/src/nest/jobs.module.ts': { starts: 'onApplicationBootstrap', because: "checks that each job's dependencies resolve" },
  'packages/jobs/src/adapters/local-limiter.ts': { starts: 'setTimeout, setTimeout', because: 'lets the next waiter through' },
  'packages/jobs/src/adapters/system-clock.ts': { starts: 'setTimeout', because: 'waits' },
  'packages/jobs/src/redis/redis-limiters.ts': { starts: 'setTimeout', because: 'waits' },
};

/** What answers a request, or runs before what does. */
const ANSWERS = /@(Controller)\b|\b(?:app|adapter|http|httpAdapter\??)\.(use)(?=\()/g;

/** What says who the request is from, for each file that answers one. On Nest it is always the one boundary. */
const REQUESTS: Readonly<Record<string, Acts | { answers: string; because: string }>> = {
  'runtime/nest-access.module.ts': { starts: 'use', sets: 'enterAsSignedIn(request, requester, next)' },
  'src/emitters/http/index.ts': { starts: 'use', sets: "whoIsAsking(app.system('requester'), app.system('access'))" },
  'runtime/http/hono.ts': { answers: 'use, use, use', because: 'closes the connection of an unread body, refuses by address and caps the body: they only turn away or add a header, and `createApp` mounts them' },
  'runtime/sync/nest.ts': { answers: 'Controller, use', because: 'comes after the boundary; its middleware leaves a body unread, and the gateway asks its token' },
  // What its two routes do is `closeConnect`'s, which saves the account as whoever started the connect (AUTH-2).
  'runtime/subsystems/auth/controllers/auth.controller.ts': { starts: 'Controller', sets: 'ports.access.runAs(storeAs', in: 'runtime/subsystems/auth/runtime/connect-account.ts' },
  'templates/entity/new/backend/controller.ejs.t': { answers: 'Controller', because: 'comes after the boundary' },
  'templates/entity/new/backend/search-controller.ejs.t': { answers: 'Controller', because: 'comes after the boundary' },
  'src/cli/shared/open-controller-check.ts': { answers: 'Controller', because: 'looks for the words in generated files, and answers nothing' },
};

/** The files that call `withRequester`. Anything else that runs work as somebody goes through `runAs` or `enterRequest`. */
const ENTERS_A_REQUESTER: Readonly<Record<string, string>> = {
  'runtime/base-classes/tenant-context.ts': '`enterRequest` and the scope helpers',
  'runtime/access/grant-resolver.ts': '`runAs`',
  'runtime/access/testing.ts': "`asActor`, for an app's tests",
  'runtime/access/access.ts': 'names it in an error',
  'runtime/sync/feed-fields.ts': "the feed's own request again, the requester it came with, grants and all",
};

/** The code without its comments. */
const without = (source: string): string => withNestNames(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*(\/\/|\*).*$/gm, ''));
const matched = (source: string, what: RegExp): string => [...without(source).matchAll(what)].map((m) => m.slice(1).find((group) => group !== undefined)!).join(', ');

const found = new Map<string, string>();
const answering = new Map<string, string>();
const entering: string[] = [];
for (const pattern of SHIPPED) {
  for (const file of new Glob(pattern).scanSync({ cwd: ROOT })) {
    if (NOT_SHIPPED.test(file)) continue;
    const source = readFileSync(join(ROOT, file), 'utf8');
    const starts = startsIn(source);
    if (starts.length > 0) found.set(file, starts.join(', '));
    const answers = matched(source, ANSWERS);
    if (answers !== '') answering.set(file, answers);
    if (/\bwithRequester\(/.test(without(source))) entering.push(file);
  }
}

describe('who a request is from (ACCESS-2b-2)', () => {
  it.each([...answering].sort())('%s', (file, answers) => {
    const row = REQUESTS[file];
    if (!row) {
      throw new Error(`${file} answers a request, or runs before one is answered (${answers}), and no row says what says who it is from. Add one.`);
    }
    expect(answers).toBe('answers' in row ? row.answers : row.starts);
    if ('sets' in row) expect(startsWithActor(row, file)).toBe(true);
  });

  it('every row is of a file that answers one', () => {
    expect(Object.keys(REQUESTS).filter((file) => !answering.has(file))).toEqual([]);
  });

  it('nothing else enters a requester by hand: it would carry no grants, and a permission asked for in it would throw', () => {
    expect(entering.sort()).toEqual(Object.keys(ENTERS_A_REQUESTER).sort());
  });
});

describe('who starts work with nobody asking', () => {
  it.each([...found].sort())('%s', (file, starts) => {
    const row = CENSUS[file];
    if (!row) {
      throw new Error(
        `${file} starts work with no caller (${starts}), and no row says who it runs as. If it reaches an entity, run it ` +
          'through runAs on the access step, as systemActor(tenantId), and add a row with that call. If not, add a row that says why.',
      );
    }
    // A new timer or listener in a file that has a row already: say who that one runs as too.
    expect(starts).toBe(row.starts);
    if ('sets' in row) expect(startsWithActor(row, file)).toBe(true);
  });

  it('every row is of a file that starts work', () => {
    expect(Object.keys(CENSUS).filter((file) => !found.has(file))).toEqual([]);
  });

  it('sees each kind of start, and none in a comment', () => {
    const source = [
      '  setTimeout(() => work(), 5);',
      '  globalThis.setInterval(work, 5);',
      "  socket.on('message', work);",
      '  @OnEvent(OrderPlaced.eventName)',
      '  async onModuleInit(): Promise<void> {',
      '  await channel.subscribe(name);',
      '  new bullmq.Worker(queue, work);',
      '  start: async ({ bus }) => {',
      '  async start({ db }) {',
      '  process.nextTick(work);',
      '  socket.addListener("message", work); redis.on(`pmessage`, work); redis.psubscribe("a.*");',
      "  @MessagePattern('order') @EventPattern('order')",
      '  const wake = new PgNotifyListener({ onNotify: work });',
      '  // setTimeout(work, 5)',
      '  /* setInterval(work, 5) */',
      "  clearTimeout(timer); limiter.setTimeout(5); index(name).on(table.id); signal.addEventListener('abort', stop);",
      '  restart({ db }); this.start(); async start(): Promise<void> {',
    ].join('\n');
    expect(startsIn(source)).toEqual([
      ...['setTimeout', 'setInterval', 'message', 'OnEvent', 'onModuleInit', 'subscribe', 'Worker', 'start', 'start', 'nextTick'],
      ...['message', 'pmessage', 'psubscribe', 'MessagePattern', 'EventPattern', 'PgNotifyListener'],
    ]);
  });
});

function startsWithActor(row: Acts, file: string): boolean {
  return readFileSync(join(ROOT, row.in ?? file), 'utf8').includes(row.sets);
}
