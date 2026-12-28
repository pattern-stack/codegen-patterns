/**
 * Over HTTP/1.1 feeds take turns: one without a place pauses 5 s before it asks. A workspace changes its custom fields while
 * such a feed is in its pause, and starting it over ends that pause.
 */
import { madeUp } from './made-up/fields-server';

// No pause is waited out: each is held here until the script ends it. The page's other timers are the machine's.
const pauses = new Set<() => void>();
const timer = globalThis.setTimeout;
const untimer = globalThis.clearTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) => {
	if (ms !== 5_000) return timer(run, ms);
	pauses.add(run);
	return run;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((handle: never) => void (pauses.delete(handle) || untimer(handle))) as typeof clearTimeout;

// A page at `http:` with no locks: two of its feeds wait at once.
const { server, printed, wait, same, defined, feedOf, openings, until, answered } = madeUp('http://app.test/');
const { accountCollection, accountNoteCollection, purchaseCollection, setSession, feedProblem } = await import('../apps/frontend/src/generated/index');

setSession('ada');
for (const other of [accountCollection, accountNoteCollection]) other.subscribeChanges(() => {});
await until('two other feeds hold the places', () => feedOf('accounts').waiting !== null && feedOf('account_notes').waiting !== null);
purchaseCollection.subscribeChanges(() => {});
await until('the purchases are read, and their feed pauses', () => purchaseCollection.status === 'ready' && pauses.size === 1);
const keys = (): string => [...new Set([...purchaseCollection.values()].map((row) => Object.keys(row.fields ?? {}).join()))].join(';');
same('its rows', [purchaseCollection.size, keys(), openings()], [2, 'budget', 1]);
const sizes = new Set<number>();
const sampled = setInterval(() => sizes.add(purchaseCollection.size), 1);

// The pause ends, the feed asks and hears of the change, and pauses again. The page's wait before it starts over is longer.
server.part = 0.1;
defined('v2', { id: 'f1', key: 'spend', type: 'number' });
const asked = feedOf('purchases').asked.length;
for (const run of [...pauses]) {
	pauses.delete(run);
	run();
}
await until('the feed has asked, and pauses again', () => feedOf('purchases').asked.length === asked + 1 && pauses.size === 1);
await wait(100);
same('in its pause, not yet started over', [pauses.size, openings(), keys()], [1, 1, 'budget']);

// Nothing ends this pause but the start over.
await until('the rows are read anew', () => keys() === 'spend' && pauses.size === 1);
await wait(1_000);
same('one opening', openings(), 2);
same('never without rows', [...sizes], [2]);
same('no miss', feedProblem('purchases'), null);
same('nothing printed but that feeds take turns', printed.filter((said) => !said.includes('at most 2 of them wait')), []);
// The other feeds are as they were.
await answered('accounts');

clearInterval(sampled);
console.log('fields live turns OK: a feed in its pause is started over, and its rows stay on the page meanwhile');
process.exit(0);
