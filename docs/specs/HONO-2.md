# HONO-2: a Hono app that is served safely without code written by hand

**Status:** built. Steps 2 and 5 were built apart from the rest: 2 with the live feeds (SYNC-2), 5 on its own.

## What was there before

`codegen project init --wiring pattern-stack --http hono` writes a `main.ts` that composes, starts, serves `createApp` on `http.port`, and stops on a signal. What it lacked:

- It listened on every address of the machine, not only on this machine's own.
- Nothing checked for which address a request was sent, or, but for the live feeds, from which page.
- A live feed's request is held open, so a stop waits ten seconds for it and then ends as a failure.

## The steps

| | What | Where |
|---|---|---|
| 1 | **Which addresses the app answers at** | runtime, in front of everything `createApp` serves |
| 2 | A feed only for somebody who is still a member | built (SYNC-2): every feed request asks who is calling |
| 3 | A stop ends what is held open | `createApp`'s `stopping`, which the scaffolded `main.ts` aborts |
| 4 | A page for the API document at `openapi.path`, as Nest has one | runtime |
| 5 | MCP under `Bun.serve` | built |
| 6 | The guide: one section of the set-up page | docs |

No server file is needed: 1 and 4 are in `createApp`. Who is asking stays the app's.

## 1. Which addresses

A web page can point a name of its own at an address on somebody's machine, and the browser then lets it read what the app there answers. And any page can send a request to any app, with the sign-in the browser holds for that app.

**One check in `createApp`, before anybody is asked who they are, for every way in:** REST, `/trpc`, `/mcp`, the feeds, the API document, an address the app doesn't have, and what an app adds to the Hono app it gets back. It is `addressCheck` in `runtime/http/origin.ts`, and it asks two things, in this order.

**`Host`: was the request sent to a name of this app's?** It stops a name of an attacker's own that points here: to a browser that page is `same-origin`, and its `Origin` equals its `Host`, so nothing but `Host` tells it apart.

- Asked when the app listens for this machine alone (a loopback address), and wherever `HTTP_HOSTS` is set. Else not: an app that listens further can't know its own names.
- `localhost` passes, and what `HTTP_HOSTS` adds, on any port. **An address in digits passes too** (`127.0.0.1`, `[::1]`, `10.0.3.7`): nobody can point one of those anywhere, so it is no name of an attacker's. A load balancer's and a container platform's health checks ask by address, and would take the app out of service on a 403.
- Letter case, a dot at the end and the port make no difference. No `Host`, two, or one that can't be read is a 403; for one that can't be read (`web.1:3000`) it sends nobody to `HTTP_HOSTS`, which couldn't hold it.
- **HTTP/2 has no `Host`:** the name is in `:authority`, which `@hono/node-server` leaves out of the headers. `useAddressCheck` reads it from the request that Node's server took in (`c.env.incoming`), and only from one that is HTTP/2. **A `Host` that is there
  holds.** The request's URL is no evidence: with no name to go by, the package fills it with the address the app listens on, and over HTTP/1.0 with whatever the request line says. Tried on Node 25 and on Bun's `node:http2`; `Bun.serve` (1.3) spoke HTTP/1.1
  alone when asked for HTTP/2. An app that wraps `createApp(…).fetch` hands on its second argument too, or an HTTP/2 request has no name.
- Without a name from either, the 403 says how a health check asks. So a server or a proxy that drops the name doesn't turn the check off.

**`Origin`: is the page the app's own?** (`foreignPage`)

- It names a page: that passes when it is in `HTTP_ORIGINS`, when the browser says `Sec-Fetch-Site: same-origin` (no page can forge it, and it is right whatever a proxy does to `Host`), or, without the browser's word, when the page's host is the request's own `Host` (a web page's, http or https: an app shell's `localhost` is no address of the app's). Else 403.
- **`HTTP_ORIGINS` takes an app shell's origin too** (`capacitor://localhost`, `chrome-extension://<id>`), compared letter by letter, as the browser sends it: `URL.origin` is the word "null" for every such scheme, so two of them would look equal.
  `null` is refused at the start (any site can make a page that has it), `*` (every page there is), and `data://…` and `blob://…`, which no browser sends; the 403 for a page without an origin doesn't send anybody to the setting.
- It names none, and the browser says the request comes from another site (`Sec-Fetch-Site: cross-site`, `same-site`, or anything but `same-origin` and `none`): **403 for anything but a `GET` or a `HEAD`.**
- **Such a `GET` passes.** It is what a browser sends for a link: from another site to the API document, from a mail to a page of the app. The page it comes from can't read the answer: a page that wants to has to ask with an `Origin`, and is refused above. No generated `GET` changes anything.
- It names none and the browser says nothing: a server, a command line, an AI client. Passes.

**The refusals** are 403s with a `code`, `foreign_host` or `foreign_page`. Each names the setting and what was refused, and is never kept by a cache.

### Where it listens

- `HTTP_LISTEN_ON` (`http.listenOn`) is `127.0.0.1` by default: this machine alone. The scaffolded `main.ts` listens there and passes it to `createApp`.
- **`createApp(app, { listenOn })` can't do without it:** the type asks for it, and where it is missing or no address all the same, the app doesn't start, and the error names the line to write. It is never read as "answers every name".
- **In a container, or for other machines, it must be set** (`0.0.0.0`). The start prints where the app listens and how to change it.
- `HTTP_HOSTS` (`http.hosts`) and `HTTP_ORIGINS` (`http.origins`) are empty by default. All three are the HTTP layer's own settings, so `.env.example` and `project settings` have them.

### What is said

| When | What |
|---|---|
| The app listens beyond this machine and `HTTP_HOSTS` is empty | one warning at the start: `Host` isn't checked, and setting it turns the check on. It says which names belong there, and when the app's own page belongs in `HTTP_ORIGINS` |
| The app starts, wherever it listens | `main.ts` prints where, how to change it, and that behind a proxy on this machine `HTTP_HOSTS` comes first |
| The first refusal of each of six kinds: another name, no name, a `Host` that can't be read, a page with the browser's word on it, a page without, an `Origin` that names no site | logged once, with what the 403 says; a page without the browser's word also with the `Host` it was compared with. What the request sent is cut at a name's length, its control characters written `?` |

**`HTTP_HOSTS` holds the names requests arrive with:** what people type, or what a proxy in front puts in `Host`. With only the first, a proxy that changes `Host` gets a 403 for everybody. The warnings, the 403, the setting's description, the guide and
the changelog all say so. The mirror case is an app on 127.0.0.1 behind a proxy on its own machine that keeps `Host`: nothing passes until `HTTP_HOSTS` names what people type.

**Nothing here keeps a deployed app from starting.** A value that can't be read (`HTTP_HOSTS=https://app.example.com/`) is refused by the settings, as every other is.

### What stays

1. **Plain http behind a proxy that changes `Host`.** Browsers send `Sec-Fetch-Site` only over https and to localhost, and Safari before 16.4 not at all. An app served over plain http to anything else, behind such a proxy, answers its own page's writes with 403 until `HTTP_ORIGINS` names the page. The app can't see that at the start, so the warning, the 403 and the log say it. Letting such a write pass with a warning would open the door this step closes.
2. **An app in a container whose port signs everybody in,** or goes by where a request comes from, listens on every address, so its `Host` is checked only with `HTTP_HOSTS`. The warning says so. (An app with no port and a generated way in doesn't start: ACCESS-2c-2.) A sign-in by cookie is no such hole: the browser keeps the app's cookie for the app's own name.
3. **Nest** asks the page's half for the feeds alone, after its sign-in guard: from another site's page, nobody signed in is a 401 there, not a 403. New there, for somebody signed in: a feed's `POST` that names no page and that the browser says comes from another site is a 403. The rest of it is a step of its own.
4. **An app in front of what `createApp` returns** has its own routes outside the check. A page on another origin needs such an app, for CORS: `cors()` on the app that `createApp` returns comes after the check and the routes. The guide has the example, and a test runs it.

### Left

- **`createApp` could answer CORS itself** for the pages `HTTP_ORIGINS` names: the app knows them, and nobody would need an app in front.
- A health check over HTTP/1.0 that sends no `Host` stays a 403 where names are checked.

### Left out: `X-Forwarded-Host`

A match of `Origin` with `X-Forwarded-Host` could have passed where `Host` doesn't match, and saved the app of 1 its setting. It was tried on a real port. A form, a `fetch` with `no-cors` and a page whose preflight
the check refuses can't send the header. But an app may put a CORS step of its own in front of `createApp`, and Hono's `cors()`, as it comes, answers every page's preflight and allows whatever header it asks for. A foreign page
then sent `X-Forwarded-Host` with its own name, the write ran, and the page could read the answer. Without the rule the same request is a 403. So `HTTP_ORIGINS` it is.

## 3. A stop

A live feed's request is held open for up to some 20 seconds, so `server.close()` waited for it, the ten-second deadline ran out, and the stop ended as a failure.

`createApp(app, { stopping })` takes an `AbortSignal`. The scaffolded `main.ts` makes one, passes it, and aborts it first thing in `stop()`, before `server.close()`. On the feed's route, and nowhere else (`ShapeGatewayOptions.stopping`):

- **A request still waiting on Electric:** the request to Electric is ended, and the caller gets `feed_unavailable` (502), the answer a feed gives when it can't be read just now. No refusal of `FEED_REFUSALS` was added: each of those is about the request itself, and none asks to be tried again. Electric's client asks again after any 5xx, from the same place, so nothing is lost.
- **An answer under way finishes.** Once Electric has answered with a status that passes, a stop no longer touches the request: it goes on to its end, like any other. Breaking it off would leave the reader's list dead, because Electric's client doesn't ask again after a broken body.
- **A request that comes after the signal** gets `feed_unavailable`, and Electric isn't asked.
- Its answer says `connection: close` (HTTP/1 only). On Node a server that is closing otherwise waits some seconds for the idle connection.

**Ordinary requests are left to finish,** up to the ten seconds. Nothing that writes is cut. The signal lives as long as the app, so each request takes its listener off when it ends.

**MCP holds nothing open,** so the signal does nothing there: it has no session, a `GET` for a stream is a 405, and `subscriptions/listen`, which this server has nothing to say on, is acknowledged and ended in one answer. **tRPC** has queries and mutations only.

**Nest** isn't part of this step.

An app with a `main.ts` from before passes no `stopping`, and stops as it did.

## 4. A page for the API document

With `openapi.enabled`, `createApp` puts Swagger UI at `openapi.path`, as Nest has one, beside the document at `<path>-json` (`useApiPage`, `runtime/http/api-page.ts`). Off with `openapi.enabled`.

- **`swagger-ui-dist` is an optional package** (`5.17.14` or `5.18.2`, the two it was run with; `@nestjs/swagger` pins one of them). Without it the path answers a short page that says which package to add, and the start says nothing.
- **Nothing is loaded from another site.** The app serves the package's files itself (`<path>/swagger-ui.css`, `…/swagger-ui-bundle.js`, `…/favicon-32x32.png`: a fixed list, never a name from the request), the page asks no validator, and its `content-security-policy` holds a browser to the app's own.
- The page is behind the address check like everything else, and shows only what the document holds.
- It opens with its routes showing (`docExpansion: 'list'`) and keeps a pasted token over a reload (`persistAuthorization`). A token pasted into the page stays in the browser's `localStorage`, readable by any script on that address, until somebody logs out in the page's dialog.
- **The groups** (OPENAPI-GROUPS): a Swagger UI plugin, `runtime/http/tag-group-headings.ts`, draws the groups of the document's `x-tagGroups`: going down the page, wherever the group changes there is a heading with the group's name, or, before a tag of no group that follows a grouped one, a line with no name that ends the group. The heading is a button that opens and closes all of its group, and says how many tags it has, also where a group whose tags don't follow each other is headed again. A document without groups looks as it did. A generated document has neither case (`withTagGroups` puts every tag in a group, `Other` if it has no other, and orders the tags by group); an app that changes the document afterwards can have both. The plugin is a source text, so that no transpiler's helper is in what the browser gets, and nothing is built from it in the server: an app run with `--disallow-code-generation-from-strings` still starts. Nest writes a function into its page by its `toString`, so it is given small ones that return the text. Nest's `main.ts` passes it, after Swagger's own download plugin, as `swaggerOptions.plugins: NEST_SWAGGER_PLUGINS`.
- It comes after the entities' routes, so an entity's route at the same address wins, as on Nest. Its addresses are read from the request, so it works where the app is mounted under a prefix.
- The parity gate's list of known differences had no entry for the page, so none went.

## 6. The guide

`docs/CONSUMER-SETUP.md`, "An HTTP server on Hono", holds everything an app on Hono needs: the commands, what `main.ts` does, the settings, a page on another origin (CORS), who is asking (a port of the app's own, or identity and its principal source), the API document and its page, and a `main.ts` from before. The other places in that file link to it.

Both examples of who is asking are for development: a key from the environment, and nobody is signed in while it is unset.

The comment in the scaffolded `main.ts` still names "Who may call a generated route", which links to the section.

## Tests

The page: `runtime/http/api-page.spec.ts` on a real port, with the package `@nestjs/swagger` brings; rendered once in a headless Chrome with each version. The headings: the same file, the plugin over a made-up page; seen in a headless Chrome on Hono and Nest. The Hono smoke adds `swagger-ui-dist@5.18.2` and serves the page and its files (`fixtures-hono-usage/page-check.ts`), after the check that runs without it.

A stop: `runtime/sync/stopping.spec.ts`, over a made-up Electric on a real port under `@hono/node-server` on Bun: a waiting request is answered, one under way arrives whole, 12 waiting requests share one listener on the signal, and none is left after 100 requests. The Hono smoke sends SIGTERM to the `main.ts` that `init` writes with a feed
open (`fixtures-hono-usage/stop-check.ts`): exit 0 in under three seconds. `runtime/mcp.spec.ts` holds that MCP keeps nothing open.

On a real port, under Node's server and under `Bun.serve`:

- a foreign `Host` and a foreign `Origin` on REST, `/trpc`, `/mcp`, the feeds' route and the document: each 403, with nothing run and nobody asked who they are, and sent as it should be a 401 on every generated way in when nobody is signed in (`cli/hono-routes-sign-in.test.ts`);
- a name of the attacker's own for this machine, with an `Origin` that equals it and `same-origin`, is a 403 on a write;
- no `Origin` passes; `same-origin` with another `Host` passes when the app is deployed;
- each warning is said once; the 403 for an unknown origin names `HTTP_ORIGINS`.

Where: `src/__tests__/targets/http.test.ts` runs the generated `createApp` with every way in, a feed and a route of the app's own, under `Bun.serve` and under `@hono/node-server` on Bun; `address-check.spec.ts` runs the check on Node
itself, which hands on two `Host`s differently, and over HTTP/2 on Node and Bun; `origin.spec.ts` has the spellings, and what is logged. The Hono smoke runs the `main.ts` that `init` writes (`fixtures-hono-usage/addresses-check.ts`), alone, deployed, and with every setting set. The feeds' route is
in the first and in the suite that runs with Electric.

`@hono/node-server` answers some hosts with a 400 of its own before the app sees them: one that isn't spelled as an address spells it (`127.1`, `[0:0:0:0:0:0:0:1]`), and none at all.
