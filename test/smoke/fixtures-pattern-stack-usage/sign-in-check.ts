/**
 * The pattern-stack smoke's own sign-in (ACCESS-2c-2, gate 9), on Postgres: it looks a person up through identity's
 * `UserService`, and adds them the first time. It runs as `system`, which must be granted both, and the note that
 * `subsystem install identity` leaves in the config says so. Copied into the project's `src/`, one mode per process:
 *
 * - `refused <url>`: before the note is followed, nobody is let in and nobody is added. Prints what the sign-in was refused.
 * - `added <url>`: after it, the first sign-in adds the person and the second finds them.
 */
import { sql } from 'drizzle-orm';
import { composeApp } from './compose';
import type { App } from './generated/commands';
import type { RequesterContext } from './shared/base-classes/tenant-context';
import { ForbiddenError, errorBody } from './shared/errors';
import { requestFacts, resolveRequester, type RequesterPort } from './shared/requester';

const EMAIL = 'first-sight@smoke.test';

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`sign-in-check: ${what}`);
};

/** An author's sign-in: whoever the header names, added on first sight. A test's; never an app's (anyone can send a header). */
const signInOf = (app: App): RequesterPort => ({
  resolve: async (request) => {
    const email = request.header('X-Smoke-Email');
    if (!email) return { refusal: { reason: 'unauthenticated', detail: 'nobody is signed in', instead: 'sign in, then try again' } };
    const users = app.module('identity').user.service;
    const user = (await users.findByEmail(email)) ?? (await users.create({ email, displayName: null }));
    return { requester: { userId: user.id, roles: [] } };
  },
});

/** The call every way in makes before it runs anything. */
const signIn = (app: App): Promise<RequesterContext> =>
  resolveRequester(signInOf(app), app.system('access'), requestFacts('/anything', { 'X-Smoke-Email': EMAIL }));

/** The person's rows as they are stored, whoever may read them. */
const stored = async (app: App): Promise<string[]> => {
  const { rows } = await app.system('database').db.execute<{ id: string }>(sql`SELECT id FROM users WHERE email = ${EMAIL}`);
  return rows.map((row) => row.id);
};

const MODES: Readonly<Record<string, (app: App) => Promise<void>>> = {
  refused: async (app) => {
    const said = await signIn(app).then((who) => who, (err: unknown) => err);
    assert(said instanceof ForbiddenError, `a sign-in whose look-up nobody granted to system should be refused, and was ${JSON.stringify(said)} ${String(said)}`);
    assert((await stored(app)).length === 0, 'a refused sign-in added the person');
    console.log(`refused: ${JSON.stringify(errorBody(said as ForbiddenError))}`);
  },
  added: async (app) => {
    const first = await signIn(app);
    const [id, ...others] = await stored(app);
    assert(id !== undefined && first.userId === id, `the first sign-in adds the person, and is them: ${JSON.stringify({ first, id })}`);
    const second = await signIn(app);
    assert(second.userId === id && others.length === 0 && (await stored(app)).length === 1, `the second finds them, and adds nobody: ${JSON.stringify(second)}`);
    assert(second.grants?.size === 0, 'and they hold nothing of what system may do');
  },
};

const [mode, url] = process.argv.slice(2);
const run = MODES[mode ?? ''];
if (!run || !url) throw new Error(`usage: sign-in-check <${Object.keys(MODES).join('|')}> <database url>`);
const app = composeApp({ databaseUrl: url });
await app.start();
try {
  await run(app);
} finally {
  await app.stop();
}
