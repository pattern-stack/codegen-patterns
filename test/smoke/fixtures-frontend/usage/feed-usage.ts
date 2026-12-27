// CONSUMER-OWNED, not generated: the type gate for what a page is told of a live feed. `run/feed-problems.ts` runs it.
//
// `tsc` fails if the line under a `@ts-expect-error` stops being an error.
import {
	accountHooks,
	feedProblem,
	type FeedId,
	type FeedProblem,
	store,
	useAccountGraph,
	useAccountList,
	useFeedProblem,
	useMeetingsWithBase,
	useMeetingWithBase,
} from '../apps/frontend/src/generated/index';
import type { Account } from '../apps/frontend/src/generated/rows/index';

export function feedGate(id: string | null): unknown {
	// One feed, or the first problem of several. One that is false or null is left out.
	const problem: FeedProblem | null = useFeedProblem('accounts');
	const several: FeedProblem | null = useFeedProblem('accounts', id !== null && 'opportunities', null);
	// A link is a feed too.
	const link: FeedProblem | null = feedProblem('opportunity_tags');
	// @ts-expect-error `contact` is read over REST: it has no feed
	useFeedProblem('contacts');

	// It is an Error, so it goes wherever one does, and it says which feed, what code can tell apart, and the status.
	const error: Error | null = problem;
	const told: { feed: FeedId; reason: string; message: string; status: number | null } | null = problem;
	// @ts-expect-error there may be nothing wrong
	const always: FeedProblem = useFeedProblem('accounts');

	// The accessors say it beside `isError`.
	const ofGraph: FeedProblem | null = useAccountGraph(id, { opportunities: true }).problem;
	const ofKinds: FeedProblem | null = useMeetingsWithBase().problem;
	const ofKind: FeedProblem | null = useMeetingWithBase(id).problem;

	// A live entity's hooks keep the types of the factory's, and so does the store over them.
	const accounts: Account[] = useAccountList({ pageSize: 10, enabled: id !== null }).data;
	const listError: Error | null = useAccountList().error;
	// @ts-expect-error a list takes no filter
	useAccountList({ where: { status: 'active' } });
	const one: Account | undefined = accountHooks.useGet(id).data;
	const created: Promise<Account> = accountHooks.useCreate().mutateAsync({ name: 'one' });
	const rows: Account[] = store.accounts.useData().rows;
	// @ts-expect-error a row is an Account, and not anything
	const notAnything: { colour: string }[] = store.accounts.useData().rows;

	return { several, link, error, told, always, ofGraph, ofKinds, ofKind, accounts, listError, one, created, rows, notAnything };
}
