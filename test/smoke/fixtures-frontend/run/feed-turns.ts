/**
 * Over HTTP/1.1 at most four of an address's feeds wait for a change at once: each of the others pauses, asks without
 * waiting, and pauses again. The generated collections over a made-up server and made-up browser locks.
 *
 * No pause is waited out: each is held here until the case ends it. A page is one of its kind for life (what it was told,
 * what it has), so each kind is this file again, with `PAGE` set.
 */
import { Window } from 'happy-dom';

const kind = process.env.PAGE ?? 'http';
const window = new Window({ url: kind.startsWith('https') ? 'https://app.test/' : 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: window[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
let hidden = false;
Object.defineProperty(window.document, 'hidden', { get: () => hidden, configurable: true });
const show = (shown: boolean): void => {
	hidden = !shown;
	window.document.dispatchEvent(new window.Event('visibilitychange'));
};

// ---- The pauses of 5 s. The case ends them; every other timer is the machine's.
const PAUSE = 5_000;
const pauses = new Set<{ run: () => void }>();
const timer = globalThis.setTimeout;
const untimer = globalThis.clearTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) => {
	if (ms !== PAUSE) return timer(run, ms);
	const pause = { run };
	pauses.add(pause);
	return pause;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((handle: never) => void (pauses.delete(handle) || untimer(handle))) as typeof clearTimeout;
const wait = (ms: number): Promise<void> => new Promise((resolve) => timer(resolve, ms));

// ---- The browser's locks, which the windows of an address share.
const locked = new Set<string>();
const locks = {
	request: async (name: string, _: { ifAvailable: boolean }, run: (lock: { name: string } | null) => unknown): Promise<unknown> => {
		await null;
		if (kind === 'locks refused') throw new Error('refused');
		if (locked.has(name)) return run(null);
		locked.add(name);
		try {
			return await run({ name });
		} finally {
			locked.delete(name);
		}
	},
};
Object.defineProperty(navigator, 'locks', { value: kind === 'no locks' ? undefined : locks, configurable: true });

// ---- The browser's record of its requests. A page at `http:` needs none.
const cameOver = kind === 'https h2' ? 'h2' : 'http/1.1';
const ended = new Set<{ name: string; nextHopProtocol: string }[]>();
class Observer {
	private readonly own: { name: string; nextHopProtocol: string }[] = [];
	observe(): void {
		ended.add(this.own);
	}
	takeRecords() {
		return this.own.splice(0);
	}
	disconnect(): void {
		ended.delete(this.own);
	}
}
Object.defineProperty(globalThis, 'PerformanceObserver', { value: kind.startsWith('https') ? Observer : undefined, configurable: true, writable: true });

// ---- The server: a request that waits stays until the case answers it; any other is answered at once, up to date.
interface Asked {
	feed: string;
	live: boolean;
	cache: string | undefined;
	params: string;
}
const asked: Asked[] = [];
/** The requests that are waiting. */
const waiting = new Map<string, (how: number | 'fail') => void>();
/** The feeds whose next answer leaves them behind: there is more of them. */
const behind = new Set<string>();
let most = 0;
let answered = 0;
/**
 * An app that runs on Bun never gets Electric's header `electric-up-to-date`, which has no value, so its pages don't either; one
 * on Node passes it on. Half of the kinds are pages of each. What a page goes by is in the answer.
 */
const node = kind.startsWith('https');
const answer = (name: string, status: number, upToDate = true): Response => {
	const response =
		status === 200
			? Response.json(upToDate ? [{ headers: { control: 'up-to-date' } }] : [], {
					headers: { 'electric-handle': 'h1', 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-cursor': '1', ...(upToDate && node && { 'electric-up-to-date': '' }) },
				})
			: Response.json({ code: 'no', message: 'no' }, { status });
	Object.defineProperty(response, 'url', { value: name });
	for (const own of ended) own.push({ name, nextHopProtocol: cameOver });
	return response;
};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), window.location.href);
	const feed = url.searchParams.get('feed')!;
	const live = url.searchParams.get('live') === 'true';
	const name = `${url.href}&n=${(answered += 1)}`;
	asked.push({ feed, live, cache: init?.cache, params: [...url.searchParams.keys()].sort().join(' ') });
	if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
	if (!live) return answer(name, 200, !behind.has(feed));
	// What a feed is behind by is there to be had.
	if (behind.delete(feed)) return answer(name, 200);
	return new Promise<Response>((resolve, reject) => {
		const end = (): void => void waiting.delete(feed);
		init?.signal?.addEventListener('abort', () => {
			end();
			reject(new DOMException('aborted', 'AbortError'));
		});
		waiting.set(feed, (how) => {
			end();
			if (how === 'fail') reject(new TypeError('Failed to fetch'));
			else resolve(answer(name, how));
		});
		most = Math.max(most, waiting.size);
	});
}) as typeof fetch;

const warnings: string[] = [];
console.warn = (...said: unknown[]) => void warnings.push(said.join(' '));
console.error = () => {};

const generated = await import('../apps/frontend/src/generated/index');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 300 && !holds(); i += 1) await wait(5);
	if (!holds()) throw new Error(`never: ${what} (${waiting.size} waiting, ${pauses.size} pausing)`);
}

const collections = {
	accounts: generated.accountCollection,
	account_notes: generated.accountNoteCollection,
	audit_entries: generated.auditEntryCollection,
	communications: generated.communicationCollection,
	email_threads: generated.emailThreadCollection,
	emails: generated.emailCollection,
	meetings: generated.meetingCollection,
} as const;
type Name = keyof typeof collections;
const names = Object.keys(collections) as Name[];
const reading = new Map<Name, { unsubscribe: () => void }>();
async function open(...feeds: Name[]): Promise<void> {
	for (const feed of feeds) reading.set(feed, collections[feed].subscribeChanges(() => {}));
	await until(`${feeds.join(', ')} loaded`, () => feeds.every((feed) => collections[feed].status === 'ready'));
}
async function close(feed: Name): Promise<void> {
	reading.get(feed)!.unsubscribe();
	await collections[feed].cleanup();
}
/** Until this many wait and this many pause, and it stays so. */
async function rest(what: string, wait_: number, pause: number): Promise<void> {
	await until(`${what}: ${wait_} waiting and ${pause} pausing`, () => waiting.size === wait_ && pauses.size === pause);
	await wait(20);
	same(`${what}: waiting and pausing, a moment later`, [waiting.size, pauses.size], [wait_, pause]);
}
/** Ends every pause there is. */
function elapse(): void {
	for (const pause of [...pauses]) {
		pauses.delete(pause);
		pause.run();
	}
}
const pausing = (): Name[] => names.filter((feed) => reading.has(feed) && !waiting.has(feed));
const first = (): Name => [...waiting.keys()][0] as Name;

generated.setSession('ada');

if (kind !== 'http') {
	await open(...names);
	if (kind === 'https h2') {
		await rest('over HTTP/2 every feed waits', 7, 0);
		same('its requests: one for the rows, one that waits', asked.length, 14);
		same('what they say', [...new Set(asked.map(({ live, cache, params }) => `${live} ${cache} ${params}`))].sort(), [
			'false undefined feed log offset',
			'true undefined cursor feed handle live log offset',
		]);
		same('warnings', warnings, []);
	} else {
		const places = kind === 'https http/1.1' ? 4 : 2;
		await rest(`${kind}: ${places} wait`, places, 7 - places);
		same(`${kind}: not said before a feed has paused`, warnings, []);
		elapse();
		await rest(`${kind}, after a pause`, places, 7 - places);
		same(`${kind}: said once, with the number`, warnings.map((said) => said.includes(`at most ${places} of them wait`)), [true]);
	}
	process.exit(0);
}

// ---- No pause before a feed's first load: all seven load though no pause ever ends.
await open(...names);
await rest('seven feeds', 4, 3);
same('asked so far: seven for their rows, four that wait, and nothing ahead', asked.length, 11);
same('the first request of each feed', names.map((feed) => asked.find((one) => one.feed === feed)!.live), names.map(() => false));
same('warnings before a feed has paused', warnings, []);

// ---- After its pause a feed asks once, without waiting, past every cache, and pauses again.
const paused = pausing();
let before = asked.length;
elapse();
await rest('after a pause', 4, 3);
same(
	'what the three asked',
	asked.slice(before).map(({ feed, live, cache }) => `${feed} ${live} ${cache}`).sort(),
	paused.map((feed) => `${feed} false no-store`).sort(),
);
same('said once, with the feeds that are asked every 5 seconds', warnings, [
	`This page's live feeds come over HTTP/1.1, where a browser holds only six connections to one address, so at most 4 of them wait for a change at once. These are asked every 5 seconds instead: ${[...paused].sort().join(', ')}. Over HTTP/2 every change comes at once: serve the app with HTTP/2 in front of it, or put \`load: on_demand\` on a big table.`,
]);

// ---- A place is given back however its request ends. A place that stayed taken would leave three waiting.
waiting.get(first())!(200);
await rest('a request that was answered', 4, 3);

/** After `end`, what is left of the feeds still has four that wait, once the others have had their turn. */
async function givesBack(what: string, open_: number, end: () => unknown): Promise<void> {
	await end();
	await wait(20);
	elapse();
	await rest(what, 4, open_ - 4);
}
let gone = first();
await givesBack('a request that was refused', 6, () => waiting.get(gone)!(403));
reading.delete(gone);
await givesBack('a request that failed', 6, () => waiting.get(first())!('fail'));
await givesBack('a request the server failed', 6, () => waiting.get(first())!(503));
// The library waits a part of a second before it asks again.
await until('the two that failed are back', () => names.every((feed) => !generated.feedProblem(feed) || feed === gone));
await wait(1_500);
elapse();
await rest('once they are back', 4, 2);
gone = first();
await givesBack('a feed that was closed while it waited', 5, () => close(gone));
reading.delete(gone);

// ---- A feed that its reader closes during a pause stops at once, and asks no more.
const [shut] = pausing();
before = asked.length;
await close(shut!);
reading.delete(shut!);
same('the pauses at once', pauses.size, 0);
elapse();
await wait(30);
same('what was asked after', asked.length, before);

// ---- A tab that is hidden holds no place and pauses no more.
await open(gone, shut!);
await rest('two opened again', 4, 2);
show(false);
await rest('a hidden tab', 0, 0);
same('nothing is wrong with a feed for that', names.map((feed) => generated.feedProblem(feed)?.reason).filter(Boolean), ['no']);
show(true);
await until('the tab is back', () => waiting.size === 4);
await rest('a tab shown again', 4, 2);

// ---- A session that is over takes its places with it.
for (const who of ['bo', null, 'cy']) generated.setSession(who);
// The feed that was refused is opened anew with the rest.
await rest('the next session', 4, 3);
generated.setSession(null);
await rest('no session', 0, 0);
same('no lock is held by nobody', [...locked], []);
generated.setSession('di');
await until('another session', () => waiting.size === 4);
await wait(30);

// ---- A feed whose answer didn't bring it up to date takes no turn: what is left of it is asked for at once.
const [late] = pausing();
behind.add(late!);
before = asked.length;
elapse();
await rest('after the feed that is behind caught up', 4, 3);
same('it asked again at once, and the others once', asked.slice(before).filter(({ feed }) => feed === late).map(({ live }) => live), [false, true]);
same('the others', asked.slice(before).filter(({ feed }) => feed !== late).map(({ live }) => live), [false, false]);

// ---- The other windows of the address take their places from the same four.
generated.setSession(null);
await rest('nobody', 0, 0);
const others: (() => void)[] = [];
for (let place = 0; place < 4; place += 1) {
	void locks.request(`sync/live place ${place}`, { ifAvailable: true }, () => new Promise<void>((release) => others.push(release)));
}
await until('another window has all four', () => others.length === 4);
generated.setSession('eve');
await rest('a second window', 0, 7);
elapse();
await wait(30);
same('none waits while the other window has them', waiting.size, 0);
// The other window closes: the browser gives its places to whoever asks next.
for (const release of others) release();
await wait(20);
elapse();
await until('the places of a window that closed', () => waiting.size === 4);
same('never more than four waited', most, 4);

for (const other of ['no locks', 'locks refused', 'https http/1.1', 'https h2']) {
	const ran = Bun.spawnSync([process.execPath, '--tsconfig-override=tsconfig.frontend.json', import.meta.path], { env: { ...process.env, PAGE: other }, stdout: 'inherit', stderr: 'inherit', timeout: 60_000 });
	same(`the page of the kind: ${other}`, ran.exitCode, 0);
}
console.log('feed turns OK: over HTTP/1.1 four feeds of an address wait, the rest are asked every 5 s, and each place comes back');
process.exit(0);
