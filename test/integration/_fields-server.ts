/**
 * A generated app of `live-fields` in a process of its own, as it runs: the Hono one on Bun, the Nest one on Node. The entry is
 * written into the project's folder, and for Node built into one file there, its packages left where they are.
 *
 * Who asks is the `Authorization` header, `<user>;<workspace>`. What a test changes under a running app is in the file
 * `control.json` of that folder, which the sign-in reads on every request.
 */
import { spawnSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Control {
	/** The role of a person who has another one than the app's default, by their `Authorization`. */
	roles: Record<string, string>;
	/** While set, the app's clock stands at this moment. */
	clock: number | null;
}

const SIGN_IN = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const RealDate = Date;
let clock: number | null = null;
class StoppedDate extends RealDate {
	constructor(...args: unknown[]) {
		super(...((args.length === 0 ? [clock!] : args) as [number]));
	}
	static override now(): number {
		return clock!;
	}
}

export function signIn(header: string | undefined) {
	const control = JSON.parse(readFileSync(join(process.env.PROJECT!, 'control.json'), 'utf-8')) as { roles: Record<string, string>; clock: number | null };
	clock = control.clock;
	globalThis.Date = clock === null ? RealDate : (StoppedDate as DateConstructor);
	const [userId, tenantId] = header?.split(';') ?? [];
	if (!userId || !tenantId) return { refusal: { reason: 'unauthenticated' as const, detail: 'nobody is signed in', instead: 'sign in' } };
	const role = control.roles[header!];
	return { requester: { userId, tenantId, ...(role ? { roles: [role] } : {}) } };
}
`;

const NEST = `import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './src/app.module';
import { AUTH_USER_CONTEXT } from './src/shared/constants/tokens';
import { signIn } from './sign-in';

type Asked = { readonly headers: Readonly<Record<string, string | undefined>> };
const users = {
	getCurrentUserId: async (req: unknown) => (req as Asked).headers.authorization ?? '',
	resolveRequester: async (req: unknown) => {
		const outcome = signIn((req as Asked).headers.authorization);
		return 'requester' in outcome ? outcome.requester : {};
	},
};
class SignedInApp {}

async function main() {
	const app = await NestFactory.create(
		{ module: SignedInApp, imports: [AppModule], providers: [{ provide: AUTH_USER_CONTEXT, useValue: users }] },
		{ logger: ['error', 'warn'] },
	);
	await app.listen(0, '127.0.0.1');
	console.log('LISTENING ' + (app.getHttpServer().address() as { port: number }).port + ' ' + (process.versions.bun ? 'bun' : 'node ' + process.versions.node));
}
void main();
`;

// Bun's bundler gives a file it reaches by a `paths` alias (`@shared/...`) the standard decorators, whatever the project's
// tsconfig says, and Nest needs the old ones. So every file is transpiled with that tsconfig before it is bundled.
const BUILD = `import { readFileSync } from 'node:fs';

const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'node', trimUnusedImports: true, tsconfig: readFileSync('tsconfig.json', 'utf-8') });
const built = await Bun.build({
	entrypoints: ['serve.ts'], target: 'node', packages: 'external', outdir: 'dist', naming: 'serve.mjs', throw: false,
	plugins: [{ name: 'decorators', setup: (b) => b.onLoad({ filter: /\\.ts$/ }, async ({ path }) => ({ contents: transpiler.transformSync(await Bun.file(path).text()), loader: 'js' })) }],
});
if (!built.success) throw new Error(built.logs.join('\\n'));
`;

const HONO = `import { serve } from '@hono/node-server';
import { composeApp } from './src/compose';
import { createApp } from './src/generated/http';
import { signIn } from './sign-in';

const app = composeApp({ databaseUrl: process.env.DATABASE_URL! });
await app.start();
const requester = { resolve: async (request: { header(name: string): string | undefined }) => signIn(request.header('authorization')) };
serve({ fetch: createApp(app, { listenOn: '127.0.0.1', requester }).fetch, port: 0, hostname: '127.0.0.1' }, ({ port }) =>
	console.log('LISTENING ' + port + ' ' + (process.versions.bun ? 'bun ' + process.versions.bun : 'node')),
);
`;

function run(command: string, args: string[], cwd: string): void {
	const done = spawnSync(command, args, { cwd, encoding: 'utf-8' });
	if (done.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${done.status}):\n${done.stdout}${done.stderr}`);
}

/** Writes the entry, and answers what starts it. */
const ENTRIES: Readonly<Record<'nest' | 'hono', (dir: string) => string[]>> = {
	nest: (dir) => {
		writeFileSync(join(dir, 'serve.ts'), NEST);
		writeFileSync(join(dir, 'build.ts'), BUILD);
		run('bun', ['build.ts'], dir);
		return ['node', 'dist/serve.mjs'];
	},
	hono: (dir) => {
		writeFileSync(join(dir, 'serve.ts'), HONO);
		return ['bun', 'serve.ts'];
	},
};

export interface Served {
	readonly url: string;
	/** What runs it, as it says itself. */
	readonly runtime: string;
	control(change: Partial<Control>): void;
	stop(): void;
}

export async function serveApart(target: 'nest' | 'hono', dir: string, env: Record<string, string>): Promise<Served> {
	const now: Control = { roles: {}, clock: null };
	const control = (change: Partial<Control>) => {
		Object.assign(now, change);
		writeFileSync(join(dir, 'control.next'), JSON.stringify(now));
		renameSync(join(dir, 'control.next'), join(dir, 'control.json'));
	};
	control({});
	writeFileSync(join(dir, 'sign-in.ts'), SIGN_IN);
	const child = Bun.spawn(ENTRIES[target](dir), { cwd: dir, env: { ...process.env, ...env, PROJECT: dir }, stdout: 'pipe', stderr: 'inherit' });
	let said = '';
	const listening = new Promise<{ port: string; runtime: string }>((ready, gone) => {
		void (async () => {
			for await (const chunk of child.stdout) {
				const text = new TextDecoder().decode(chunk);
				said += text;
				const found = /^LISTENING (\d+) (.*)$/m.exec(said);
				if (found) ready({ port: found[1]!, runtime: found[2]! });
				else process.stdout.write(text);
			}
			gone(new Error(`the ${target} app ended before it listened (${await child.exited}):\n${said}`));
		})();
	});
	const { port, runtime } = await listening;
	return { url: `http://127.0.0.1:${port}`, runtime, control, stop: () => child.kill() };
}
