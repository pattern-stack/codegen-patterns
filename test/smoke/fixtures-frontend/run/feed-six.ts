/**
 * Over HTTP/1.1 a browser holds six connections to one address, and a feed that waits for a change takes one: a page that
 * holds six says so, once, in the console. The generated collections over a made-up server and a made-up record of the
 * browser's requests, which says what each answer came over.
 *
 * The page is warned once in its life, so each way of being told is a page of its own: this file again, with `PAGE` set.
 */
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: window[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---- The browser's record. An observer is given the requests that end while it watches.
/** What the browser says an answer came over: '' is what it says of another address that doesn't allow more, null that it has no entry. */
let cameOver: string | null = 'h2';
class Observer {
	static readonly watching = new Set<Observer>();
	private ended: { name: string; nextHopProtocol: string }[] = [];
	observe(): void {
		Observer.watching.add(this);
	}
	takeRecords() {
		return this.ended.splice(0);
	}
	disconnect(): void {
		Observer.watching.delete(this);
	}
	static record(name: string): void {
		if (cameOver !== null) for (const observer of Observer.watching) observer.ended.push({ name, nextHopProtocol: cameOver });
	}
}
// A test's page may have none.
const value = process.env.PAGE === 'no observer' ? undefined : Observer;
Object.defineProperty(globalThis, 'PerformanceObserver', { value, configurable: true, writable: true });

// ---- The server: every feed has its rows, none of which ever changes, but `price_lists`, which it refuses.
let answered = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input), 'http://app.test');
	// A change is waited for, and none comes.
	if (url.searchParams.get('live') === 'true') {
		return new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
	}
	const answer =
		url.searchParams.get('feed') === 'price_lists'
			? Response.json({ code: 'not_granted', message: 'no' }, { status: 403 })
			: Response.json([{ headers: { control: 'up-to-date' } }], {
					headers: { 'electric-handle': 'h1', 'electric-offset': '1_0', 'electric-schema': '{}', 'electric-up-to-date': '' },
				});
	// A browser names the request by its whole address, and so does the answer. Each has its own here.
	const name = `${url.href}&n=${(answered += 1)}`;
	Object.defineProperty(answer, 'url', { value: name });
	Observer.record(name);
	return answer;
}) as typeof fetch;

const warnings: string[] = [];
console.warn = (...said: unknown[]) => void warnings.push(said.join(' '));

const generated = await import('../apps/frontend/src/generated/index');

function same(what: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
}
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let i = 0; i < 300 && !holds(); i += 1) await wait(10);
	if (!holds()) throw new Error(`never: ${what}`);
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
async function close(...feeds: Name[]): Promise<void> {
	for (const feed of feeds) {
		reading.get(feed)!.unsubscribe();
		await collections[feed].cleanup();
	}
}
/** Said after every feed has had its answer. */
async function silent(what: string): Promise<void> {
	await wait(30);
	same(what, warnings, []);
}

generated.setSession('ada');
const page = process.env.PAGE;

if (!page) {
	// ---- Over HTTP/2 and HTTP/3 there is no such limit.
	for (const protocol of ['h2', 'h3']) {
		cameOver = protocol;
		await open(...names);
		await silent(`seven feeds over ${protocol}`);
		await close(...names);
	}

	cameOver = 'http/1.1';
	// ---- A feed that was closed is out of the count.
	for (const feed of names) {
		await open(feed);
		await close(feed);
	}
	await silent('seven feeds opened and closed one after another');

	// ---- So is one that was refused, and has stopped.
	const refused = generated.priceListCollection.subscribeChanges(() => {});
	await until('the refusal', () => generated.feedProblem('price_lists')?.reason === 'not_granted');
	const five = names.slice(0, 5);
	await open(...five);
	await silent('five feeds, and one the server refused');

	// ---- And one of a session that is over: each of these is opened anew.
	const loadedAgain = () => until('the five feeds, anew', () => five.every((feed) => !generated.feedProblem(feed) && collections[feed].status === 'ready'));
	for (const who of ['bo', null, 'cy']) {
		refused.unsubscribe();
		await generated.priceListCollection.cleanup();
		generated.setSession(who);
		if (who) await loadedAgain();
		await wait(30);
	}
	await silent('five feeds after changes of session');
	same('the requests still watched: the five that wait, and none that are done with', Observer.watching.size, 5);

	// ---- The sixth.
	await open(names[5]!);
	await until('the warning', () => warnings.length > 0);
	same('the warning at the sixth over HTTP/1.1', warnings, [
		'This page holds 6 live feeds open (account_notes, accounts, audit_entries, communications, email_threads, emails), and they come over HTTP/1.1, where a browser holds only six connections to one address. So every other request of the page waits, saves too, for up to 20 seconds. Two ways out: serve the app with HTTP/2 in front of it, or put `load: on_demand` on a big table.',
	]);
	await open(names[6]!);
	await close(names[0]!);
	await open(names[0]!);
	await wait(30);
	same('warnings after a seventh, and one opened anew: still one', warnings.length, 1);

	for (const other of ['unsaid', 'no entry', 'no observer']) {
		const ran = Bun.spawnSync([process.execPath, '--tsconfig-override=tsconfig.frontend.json', import.meta.path], { env: { ...process.env, PAGE: other }, stdout: 'inherit', stderr: 'inherit', timeout: 30_000 });
		same(`the page where the browser says: ${other}`, ran.exitCode, 0);
	}
	console.log("feed six OK: a page that holds six feeds over HTTP/1.1, or can't tell, says so once");
} else {
	// ---- Not knowing is not silence.
	cameOver = page === 'unsaid' ? '' : null;
	await open(...names.slice(0, 5));
	await silent(`five feeds, protocol ${page}`);
	await open(names[5]!);
	await wait(30);
	same(`the warnings, protocol ${page}`, warnings, [
		"This page holds 6 live feeds open (account_notes, accounts, audit_entries, communications, email_threads, emails), and the browser doesn't say over which protocol. Over HTTP/1.1 it holds only six connections to one address, so every other request of the page may wait, saves too, for up to 20 seconds. Two ways out: serve the app with HTTP/2 in front of it, or put `load: on_demand` on a big table.",
	]);
}
process.exit(0);
