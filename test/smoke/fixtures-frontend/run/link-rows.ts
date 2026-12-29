/**
 * Holds that a link's rows keep their roles in the browser. `opportunity_tags` has a `role` with `choices:`, so its key
 * is the two ends and the role: one pair with two roles is two rows, and a delete of one leaves the other.
 *
 * The feed's texts are Electric's own.
 */
import { Window } from 'happy-dom';

const page = new Window({ url: 'http://app.test/' });
for (const name of ['document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'CustomEvent'] as const) {
	Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

// ---- The feed: the two rows, then, once `remove` is called, the delete of the first.
const rowOf = (role: string) => ({ opportunity_id: 'o', tag_id: 't', role });
const keyOf = (role: string) => `"public"."opportunity_tags"/"o"/"t"/"${role}"`;
const answer = (messages: unknown[], offset: string): Response =>
	Response.json([...messages, { headers: { control: 'up-to-date' } }], {
		headers: {
			'electric-handle': 'feed-1',
			'electric-offset': offset,
			'electric-cursor': '1',
			'electric-schema': JSON.stringify({ opportunity_id: { type: 'uuid' }, tag_id: { type: 'uuid' }, role: { type: 'text' } }),
		},
	});
let remove = (): void => {};

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input), 'http://app.test');
	const offset = url.searchParams.get('offset');
	if (offset === '-1') {
		return answer(['primary', 'secondary'].map((role) => ({ key: keyOf(role), value: rowOf(role), headers: { operation: 'insert' } })), '1_0');
	}
	return new Promise<Response>((resolve, reject) => {
		if (offset === '1_0') remove = () => resolve(answer([{ key: keyOf('primary'), value: rowOf('primary'), headers: { operation: 'delete' } }], '2_0'));
		init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
	});
}) as typeof fetch;

// ---- The page. Imported after the globals above: a collection reads `window` as it is made.
(await import('../apps/frontend/src/generated/session')).setSession('ada');
const { opportunityTagCollection } = await import('../apps/frontend/src/generated/collections/opportunity-tag');

const roles = (): string => [...opportunityTagCollection.values()].map((row) => row.role).sort().join(', ');
async function until(what: string, holds: () => boolean): Promise<void> {
	for (let tries = 0; !holds(); tries += 1) {
		if (tries === 500) throw new Error(`${what}, and the browser holds: ${roles() || 'no row'}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

await opportunityTagCollection.preload();
if (roles() !== 'primary, secondary') throw new Error(`one pair with two roles should be two rows, and is: ${roles() || 'no row'}`);
// The collection asks for what changes next once it has the rows.
await new Promise((resolve) => setTimeout(resolve, 100));
remove();
await until('after the delete of one role the other should stay', () => roles() === 'secondary');

console.log('link rows OK: one pair with two roles is two rows from a feed, and a delete of one leaves the other');
process.exit(0);
