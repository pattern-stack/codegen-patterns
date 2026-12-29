/**
 * Holds that a day is its text and a moment is a `Date`, however they arrive: over REST (a list, one record, a related
 * row and a part nested in it, a write's answer), in what a write sends, and from a feed. The moments are of two kinds,
 * with a time zone and without (which is UTC). The process is five hours off UTC, where `new Date` of a text with no zone
 * gives another moment, and `new Date` of a day shows the day before. A feed's columns arrive under the row's property
 * names.
 *
 * The server's answers are the generated routes' and Electric's own texts: a day is `2026-01-31` in both.
 */
import { Window } from 'happy-dom';

process.env.TZ = 'America/New_York';
if (new Date(2026, 0, 31).getTimezoneOffset() !== 300) throw new Error('this file has to run five hours off UTC, or it holds nothing');

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

// ---- The server. REST answers in JSON's text, the feed in Postgres's.
const rest = { id: '1', name: 'one', renewsOn: '2026-01-31', checkedAt: '2026-01-31T23:30:00.500Z', createdAt: '2026-01-31T23:30:00.500Z' };
const fed = { id: '1', name: 'one', address_line_2: 'Unit 2', renews_on: '2026-01-31', checked_at: '2026-01-31 23:30:00.5', created_at: '2026-01-31 23:30:00.5+00', updated_at: '2026-02-01 05:00:00.5+05:30' };
const parent = { id: '2', name: 'two', renewsOn: '2026-03-01', checkedAt: '2026-03-01T08:00:00.000Z' };
const note = { id: 'n', accountId: '1', body: '2026-01-31', notedOn: '2026-04-01' };
const answers: Record<string, unknown> = {
	'GET /api/accounts': { items: [{ ...rest, parentAccount: parent }, { ...rest, id: '3', renewsOn: null, parentAccount: null }], page: 1, pageCount: 1, total: 2, pageSize: 50, nextCursor: null },
	'GET /api/accounts/1': { ...rest, parentAccount: parent, notes: [note] },
	'PATCH /api/accounts/1': rest,
};

/** The bodies of the writes, as sent. */
const sent: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	if (url.pathname.endsWith('/shape')) {
		if (url.searchParams.get('offset') !== '-1') {
			return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
		}
		const types = { id: 'uuid', name: 'varchar', address_line_2: 'varchar', renews_on: 'date', checked_at: 'timestamp', created_at: 'timestamptz', updated_at: 'timestamptz' };
		return Response.json([{ key: '1', value: fed, headers: { operation: 'insert' } }, { headers: { control: 'up-to-date' } }], {
			headers: {
				'electric-handle': 'feed-1',
				'electric-offset': '1_0',
				'electric-cursor': '1',
				'electric-schema': JSON.stringify(Object.fromEntries(Object.entries(types).map(([column, type]) => [column, { type }]))),
			},
		});
	}
	if (init?.method === 'PATCH') sent.push(String(init.body));
	const answer = answers[`${init?.method ?? 'GET'} ${url.pathname}`];
	return answer ? Response.json(answer) : new Response(null, { status: 404 });
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { accountApi } = await import('../apps/frontend/src/generated/api/account');
const { accountCollection } = await import('../apps/frontend/src/generated/collections/account');

function holds(what: string, got: unknown, expected: string | null): void {
	const read = got instanceof Date ? got.toISOString() : got;
	if (read !== expected) throw new Error(`${what} should be ${expected === null ? 'null' : `the date ${expected}`}, and is ${got instanceof Date ? '' : `the ${typeof got} `}${String(read)}`);
}
const MOMENT = '2026-01-31T23:30:00.500Z';
const DAY = '2026-01-31';
/** A day is the text itself: no `Date` in any time zone. */
function text(what: string, got: unknown, expected: string | null): void {
	if (got !== expected) throw new Error(`${what} should be the text ${expected}, and is ${got instanceof Date ? `the Date ${got.toISOString()}` : String(got)}`);
}

const list = await accountApi.list();
const [first, second] = list.items;
text("a list row's day", first?.renewsOn, DAY);
holds("a list row's moment with no zone", first?.checkedAt, MOMENT);
holds("a list row's moment with a zone", first?.createdAt, MOMENT);
text('the day of the row a list row refers to', first?.parentAccount?.renewsOn, '2026-03-01');
holds('the moment of the row a list row refers to', first?.parentAccount?.checkedAt, '2026-03-01T08:00:00.000Z');
text('a day that is null', second?.renewsOn, null);
holds('a related row that is null', second?.parentAccount, null);
text('a day in the second page read by `listAll`', (await accountApi.listAll())[0]?.renewsOn, DAY);

const one = await accountApi.get('1');
holds("one record's moment", one.checkedAt, MOMENT);
text("one record's related row's day", one.parentAccount?.renewsOn, '2026-03-01');
text("a part's day", one.notes[0]?.notedOn, '2026-04-01');
holds('a text that looks like a date, and is none', one.notes[0]?.body, '2026-01-31');

const written = await accountApi.update('1', { renewsOn: DAY });
text('what a write sends of a day', sent.at(-1) ?? null, JSON.stringify({ renewsOn: DAY }));
text("a write's day", written.renewsOn, DAY);
holds("a write's moment", written.createdAt, MOMENT);

await accountCollection.preload();
const row = accountCollection.get('1');
if (row?.addressLine_2 !== 'Unit 2') throw new Error(`a feed's column should arrive as the row's property \`addressLine_2\`: ${JSON.stringify(row)}`);
text("a feed's day", row?.renewsOn, DAY);
holds("a feed's moment with no zone", row?.checkedAt, MOMENT);
holds("a feed's moment with a zone", row?.createdAt, MOMENT);
holds("a feed's moment with a zone that isn't UTC", row?.updatedAt, '2026-01-31T23:30:00.500Z');

console.log('dates OK: a day is its text and a moment one `Date`, with a zone or without, over REST, in a write and from a feed, five hours off UTC');
process.exit(0);
