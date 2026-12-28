/**
 * Each pattern-stack HTTP layer's text (H-1b): `<generated>/http.ts` and the app's `main.ts`. One row per layer in
 * `HTTP_LAYERS` (`src/targets/http.ts`), typed so a layer without its renderers is a `tsc` error; no reader branches on
 * the `http` value.
 */
import type { PatternStackHttp } from '../../targets/http.js';

/** One entity whose routes `http.ts` mounts. */
export interface HttpAppEntity {
	/** Its module in the composition (`crm`), and its key there (`contact`). */
	module: string;
	key: string;
	routesFunction: string;
	/** The function beside it that registers its OpenAPI operations (H-1b2). */
	registerPathsFunction: string;
	/** The import specifier of its routes file, from `http.ts`. */
	routesImport: string;
}

export interface HttpAppInput {
	banner: string;
	entities: readonly HttpAppEntity[];
	/** The layer's runtime import (`answer`, `useNestFallbacks`, …). */
	runtimeImport: string;
	openApiImport: string;
	requester: HttpAppRequester;
	/** The other ways in the project generates (tRPC, MCP): each file's handler, and where it is mounted (`WAYS_IN`). */
	waysIn: readonly HttpAppWayIn[];
	/** The feeds' routes (SYNC-2), when an entity syncs: where they are imported from. Null: none. */
	sync: HttpAppSync | null;
	/** The routes that connect an outside account (AUTH-2). Null: the app connects no provider. */
	connect: HttpAppConnect | null;
	/** Whether the composition has the `integration` system, whose runs `stopping` asks to end (SYNC-LOCK-1). */
	integration: boolean;
}

export interface HttpAppConnect {
	/** The import specifier of the layer's connect routes, and of the Nest-free auth entry (`ConnectStrategy`). */
	routesImport: string;
	coreImport: string;
	/** The providers a person connects, in slug order: each's slug and its system's name. */
	providers: readonly { slug: string; system: string }[];
}

export interface HttpAppSync {
	/** The import specifier of the layer's feed routes (`SYNC_LAYERS`' `runtimeModule`), and of `<generated>/sync/feeds.ts`. */
	routesImport: string;
	feedsImport: string;
	/** Whether a feed has custom fields, which its route reads from the app's database. */
	customFields: boolean;
}

/** One way in `createApp` mounts beside the routes: its handler function, that file's import specifier, its path. */
export interface HttpAppWayIn {
	handlerFunction: string;
	handlerImport: string;
	mountPath: string;
}

/**
 * Who each request is from (WAYS-1): with identity installed, the composition's `requester` system; without, the port the
 * app passes to `createApp`. `routed` names the entities with a way in: with one of them, or a live feed, and no port,
 * `createApp` refuses to start (ACCESS-2c-2).
 */
export type HttpAppRequester =
	| { from: 'system' }
	| { from: 'option'; /** The import specifier of `RequesterPort`. */ portImport: string; routed: readonly string[] };

export interface HttpMainInput {
	/** The import specifiers of the app's `compose.ts` and `<generated>/http.ts`, from `main.ts`. */
	composeImport: string;
	httpImport: string;
}

export interface HttpRenderers {
	/** `<generated>/http.ts`: `createApp(app, { listenOn })`, every entity's routes and the OpenAPI document. */
	appFile(input: HttpAppInput): string;
	/** `<backend_src>/main.ts`: compose, start, serve, stop on a signal. */
	mainContent(input: HttpMainInput): string;
}

/** The parts of the Hono app that follow from where the requester comes from (WAYS-1). */
function honoRequester(requester: HttpAppRequester, sync: HttpAppSync | null, connect: HttpAppConnect | null): {
	runtimeNames: string[];
	/** `createApp`'s first line. */
	check: string;
	imports: string;
	option: string;
	/** The expressions `createApp` reads these from: the question on every request, the step before a command, the entity routes' prefix. */
	everyRequest: string;
	step: string;
	prefix: string;
} {
	if (requester.from === 'system') {
		return {
			runtimeNames: ['requesterStep', 'whoIsAsking'],
			check: '',
			imports: '',
			option: '',
			everyRequest: "whoIsAsking(app.system('requester'), app.system('access'))",
			step: "requesterStep(app.system('requester'), app.system('access'))",
			prefix: "app.system('requester').workspaces.routePrefix",
		};
	}
	return {
		runtimeNames: ['assertSignIn', 'requesterStep', 'whoIsAsking'],
		check: `  // Without a sign-in every one of these would answer 401, so the app doesn't start.
  assertSignIn(options?.requester, { routed: [${requester.routed.map((e) => `'${e}'`).join(', ')}]${sync ? ', feeds: globalThis.Object.keys(FEEDS)' : ''}${connect ? ', connect: true' : ''} });
`,
		imports: `import type { RequesterPort } from '${requester.portImport}';\n`,
		option: `  /**
   * Who each request is from, and in which workspace: your sign-in. Without one every request is from nobody, so an app
   * with a generated route${sync ? ' or a live feed' : ''}${connect ? ', or one that connects accounts,' : ''} doesn't start. (\`codegen subsystem install identity\` composes one.)
   */
  requester?: RequesterPort;
`,
		everyRequest: "whoIsAsking(options.requester ?? null, app.system('access'))",
		step: `requesterStep(options.requester ?? null, app.system('access'))`,
		prefix: "''",
	};
}

const hono: HttpRenderers = {
	appFile: (input) => {
		const { sync, connect } = input;
		const requester = honoRequester(input.requester, sync, connect);
		const mounts = input.entities.length > 0;
		const waysIn = input.waysIn.length > 0;
		const runtimeNames = [
			...['commandRoutes', 'nestJson', 'nestOpenApiDocument', 'registerCommandPaths', 'useAddressCheck', 'useApiPage', 'useCloseOnUnreadBody', 'useNestBodyLimit', 'useNestFallbacks'],
			...requester.runtimeNames,
			...(mounts ? ['pathsUnder'] : []),
			...(waysIn ? ['mountWayIn'] : []),
		].sort();
		// Each provider's `.auth` is what the author's factory returned: typed by slug, so that one without a method a connect
		// calls is a type error that names it.
		const connectRoutes = connect
			? `  // Every provider this app connects, by slug: the \`auth\` your factory returned. For one that nobody connects (client
  // credentials, or connect routes of your own), say \`auth.connect: false\` in its definitions/providers/<slug>.yaml.
  const strategies: globalThis.Record<${connect.providers.map((p) => `'${p.slug}'`).join(' | ')}, ConnectStrategy> = {
${connect.providers.map((p) => `    '${p.slug}': app.system('${p.system}').auth,\n`).join('')}  };
  // Connecting an outside account (AUTH-2). After the look-up above: the callback has to know who is signed in.
  http.route(
    '/',
    connectRoutes(
      {
        strategies: new globalThis.Map(globalThis.Object.entries(strategies)),
        oauthState: app.system('auth').oauthState,
        callbackUrl: app.system('auth').callbackUrl,
        grantSink: app.system('connections').grantSink,
        access: app.system('access'),
      },
      { prefix, step },
    ),
  );
`
			: '';
		return `${input.banner}
/**
 * The app's HTTP layer (H-1b): every entity's routes, as views of its commands, the commands that carry their own
 * binding (the workspace commands), and \`/docs-json\` with every entity's schemas and operations (H-1b2, the ones the
 * Nest target documents). Who is asking, and what they may do, is looked up once for every request, before any route, so a
 * route you mount on what \`createApp\` returns runs as whoever signed in, or as nobody (ACCESS-2b-2); a route that runs a
 * command answers a refusal. Unknown routes and crashes answer as the Nest target does. Runs on Bun and Node.
 */
import { Hono } from 'hono';
import { OpenApiRegistry, withTagGroups } from '${input.openApiImport}';
import {
${runtimeNames.map((n) => `  ${n},`).join('\n')}
} from '${input.runtimeImport}';
${requester.imports}${connect ? `import { connectRoutes } from '${connect.routesImport}';\nimport type { ConnectStrategy } from '${connect.coreImport}';\n` : ''}import { COMMANDS, type App } from './commands';
import { openapiConfig } from './app-config';
import { registerOpenApiSchemas } from './openapi';
import { OPENAPI_GROUPS } from './openapi-groups';
${sync ? `import { feedRoutes } from '${sync.routesImport}';\nimport { FEEDS } from '${sync.feedsImport}';\n` : ''}${[
	...input.waysIn.map((w) => `import { ${w.handlerFunction} } from '${w.handlerImport}';`),
	...input.entities.map((e) => `import { ${e.registerPathsFunction}, ${e.routesFunction} } from '${e.routesImport}';`),
].join('\n')}

export interface CreateAppOptions {
${requester.option}  /**
   * The address the server listens on: the \`http.listenOn\` setting, the same one \`serve\` is given. The app checks which name a
   * request was sent to only when it knows that this machine alone reaches it, or when HTTP_HOSTS names its hosts.
   */
  listenOn: string;
  /**
   * Abort it when the app stops, before the server is closed: a live feed's request, which is held open, is then answered at once
   * and its client asks again. Without it such a request is waited for.${input.integration ? "\n   * An integration run a request holds open (a webhook, \"sync now\") ends before its next record; one is closed only here\n   * before the server has waited for the request (SYNC-LOCK-1)." : ''}
   */
  stopping?: AbortSignal;
  /** Overrides of \`openapi:\` (codegen.config.yaml, emitted as \`openapiConfig\`): the document is served when enabled. */
  openApi?: { enabled?: boolean; path?: string; title?: string; version?: string; description?: string; auth?: 'bearer' | 'none' };
}

export function createApp(app: App, options: CreateAppOptions): Hono {
${requester.check}${input.integration ? "  // SYNC-LOCK-1: a run a request holds open is asked to end here, because the server waits for its requests before\n  // \\`app.stop()\\`.\n  options.stopping?.addEventListener('abort', () => app.system('integration').runs.ask(), { once: true });\n" : ''}  // Express's router (under Nest) ignores a trailing slash; Hono's must be told (case still matters: a known difference).
  const http = new Hono({ strict: false });
  // Whatever answers before a body has arrived whole closes the connection, so nobody's next request waits behind it.
  useCloseOnUnreadBody(http);
  // Which names it answers, and which pages may ask, before any route.
  useAddressCheck(http, { settings: app.system('settings').http, listenOn: options?.listenOn });
  // Before every route that runs a command${sync ? ' or gives a live feed' : ''}${connect ? ', and before a connect starts' : ''}: nobody, and whoever the requester port refuses, is answered there.
  const step = ${requester.step};
${mounts || waysIn || sync || connect ? `  // Where the entities' routes sit: under the workspace, when a request names it in the path.\n  const prefix = ${requester.prefix};\n` : ''}${sync ? `  // The live feeds (SYNC-2), before the body limit, because they have their own. Their step asks who is asking.\n  http.route(prefix, feedRoutes({ feeds: FEEDS, settings: app.system('settings').sync, ${sync.customFields ? "db: app.system('database').db, " : ''}stopping: options.stopping }, step));\n` : ''}  useNestBodyLimit(http);
  // Who is asking, and what they may do, for every other request and before any route. It turns none away.
  http.use('*', ${requester.everyRequest});
  // The document, as the Nest target's main.ts serves it: at \`<path>-json\` when \`openapi.enabled\`, with the bearer
  // scheme \`DocumentBuilder.addBearerAuth()\` adds when \`openapi.auth\` is bearer.
  const docs: { enabled: boolean; path: string; title: string; version: string; description?: string; auth: string } = {
    ...openapiConfig,
    ...options.openApi,
  };
  if (docs.enabled) {
    const openApi = new OpenApiRegistry();
    registerOpenApiSchemas(openApi);
${mounts ? '    const paths = pathsUnder(prefix, openApi);\n' : ''}${input.entities.map((e) => `    ${e.registerPathsFunction}(paths);`).join('\n')}
    registerCommandPaths(openApi, COMMANDS);
    if (docs.auth === 'bearer') openApi.registerSecurityScheme('bearer', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
    http.get(\`\${docs.path}-json\`, async (c) =>
      nestJson(
        c,
        withTagGroups(
          nestOpenApiDocument(
            await openApi.build({
              title: docs.title,
              version: docs.version,
              ...(docs.description ? { description: docs.description } : {}),
            }),
          ),
          OPENAPI_GROUPS,
        ),
        200,
      ),
    );
  }
${input.entities.map((e) => `  http.route(prefix, ${e.routesFunction}(app.module('${e.module}').${e.key}.useCases, step));`).join('\n')}
${input.waysIn.map((w) => `  mountWayIn(http, { path: '${w.mountPath}', prefix, handler: ${w.handlerFunction}(app) });\n`).join('')}${connectRoutes}  http.route('/', commandRoutes(COMMANDS, app, step));
  // The document's page, at \`openapi.path\` as Nest has one. After the routes: one of an entity's at that address wins, as on Nest.
  if (docs.enabled) useApiPage(http, { path: docs.path, title: docs.title });
  useNestFallbacks(http);
  return http;
}
`;
	},
	mainContent: (input) => `import { serve, type ServerType } from '@hono/node-server';
import { composeApp } from '${input.composeImport}';
import { createApp } from '${input.httpImport}';

/** How long a stop waits for open requests before it exits anyway. */
const SHUTDOWN_DEADLINE_MS = 10_000;

/**
 * Compose, start, and serve the HTTP layer on the \`http.listenOn\` and \`http.port\` settings. SIGINT / SIGTERM, from the start on,
 * close the server (if it is listening), then stop the composition; a stop that outlasts the deadline exits anyway. A
 * server that can't listen (the port is taken) stops the composition and exits 1. \`@hono/node-server\` runs on Bun
 * and Node alike.
 */
async function main(): Promise<void> {
  const app = composeApp();
  let server: ServerType | undefined;
  const stopping = new AbortController();
  const stop = (signal: string, code = 0) => {
    if (stopping.signal.aborted) return;
    // First, what is held open ends (a live feed's request), so that closing the server below doesn't wait for it.
    stopping.abort();
    // eslint-disable-next-line no-console
    console.log(\`\${signal}: stopping\`);
    globalThis.setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS).unref();
    const stopApp = () =>
      app.stop().then(
        () => process.exit(code),
        (err) => {
          // eslint-disable-next-line no-console
          console.error(err);
          process.exit(1);
        },
      );
    if (server) server.close(() => void stopApp());
    else void stopApp();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  await app.start();
  // A signal during start stops what started; don't serve a stopped app.
  if (stopping.signal.aborted) return;
  // Their formats checked both when the app composed.
  const { listenOn, port } = app.system('settings').http;
  const address = \`\${listenOn.includes(':') ? \`[\${listenOn}]\` : listenOn}:\${port}\`;
  // \`createApp\` is told where the server listens: it decides which names it answers by it.
  // Every generated route needs somebody signed in, so once an entity has one this stops until the app can say who is asking. Pass a
  // port that reads your sign-in, \`createApp(app, { listenOn, requester })\`, or run \`codegen subsystem install identity\`. One for development is in
  // CONSUMER-SETUP.md, "Who may call a generated route".
  server = serve({ fetch: createApp(app, { listenOn, stopping: stopping.signal }).fetch, hostname: listenOn, port: globalThis.Number(port) }, () => {
    // eslint-disable-next-line no-console
    console.log(\`listening on http://\${address}. HTTP_LISTEN_ON and PORT change it: 127.0.0.1 is this machine alone (behind a proxy on it, set HTTP_HOSTS to the names requests arrive with), 0.0.0.0 every IPv4 address (an app in a container needs that), :: every address where the system allows it\`);
  });
  server.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error(\`listening on \${address} failed:\`, err);
    stop('listen error', 1);
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Failed:', err);
  process.exit(1);
});
`,
};

export const HTTP_RENDERERS: { readonly [H in PatternStackHttp]: HttpRenderers } = { hono };

/** The file `http.ts` is written to, beside `wiring.ts`. */
export const HTTP_APP_FILE = 'http.ts';
