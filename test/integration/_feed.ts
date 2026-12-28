/**
 * Reading an Electric feed over its own HTTP protocol (SYNC-0): the first snapshot, then live.
 *
 * Written here rather than taken from `@electric-sql/client`, because the suites need what that client hides or lacks:
 * the answer as Electric gave it ({@link askElectric}), how often a feed was told to start over, and the moves of a feed
 * whose rule holds a subquery, which the client hands on without applying. A message this doesn't know fails the read.
 */
import type { FeedRule } from '../../runtime/sync/feed-rule';
import type { ElectricStack } from './_electric';

/** Where a feed is asked for: Electric itself, or a gateway in front of it, which wants to know who asks (SYNC-2). */
export type FeedSource = Pick<ElectricStack, 'shapeUrl'> & {
	readonly headers?: Readonly<Record<string, string>>;
	/** Electric itself, with nothing in front that asks it once more when it forgets a question. */
	readonly direct?: true;
};

export interface ElectricMessage {
	readonly key?: string;
	readonly value?: Readonly<Record<string, string | null>>;
	readonly headers: {
		readonly operation?: 'insert' | 'update' | 'delete';
		readonly control?: string;
		readonly event?: string;
		readonly patterns?: readonly { readonly pos: number; readonly value: string }[];
		readonly tags?: readonly string[];
		readonly removed_tags?: readonly string[];
		readonly active_conditions?: readonly boolean[];
		readonly global_last_seen_lsn?: string;
	};
}

/** Where a feed was read to: what Electric answered with the last time. */
export interface FeedPosition {
	readonly handle?: string;
	readonly offset: string;
	readonly cursor?: string;
}

export const FROM_THE_START: FeedPosition = { offset: '-1' };

export interface ElectricAnswer {
	readonly status: number;
	/** The messages of a 200 or a 409; the error of a 400. */
	readonly body: unknown;
	/** Where to read on from. After a 409, only the handle of the feed that replaces this one. */
	readonly next: { readonly handle?: string; readonly offset?: string; readonly cursor?: string };
}

/** One request to Electric, and its whole answer. `live` waits for a change instead of answering "up to date" at once. */
export async function askElectric(
	stack: FeedSource,
	/** Null: the source says itself which table and which rows it is asked for. */
	rule: FeedRule | null,
	from: FeedPosition = FROM_THE_START,
	{ live = false, signal }: { live?: boolean; signal?: AbortSignal } = {},
): Promise<ElectricAnswer> {
	const url = stack.shapeUrl();
	const ask = (name: string, value: string | null | undefined): void => {
		if (value !== null && value !== undefined) url.searchParams.set(name, value);
	};
	ask('table', rule?.table);
	ask('where', rule?.where);
	for (const [n, value] of Object.entries(rule?.params ?? {})) ask(`params[${n}]`, value);
	ask('offset', from.offset);
	ask('handle', from.handle);
	if (live) {
		ask('live', 'true');
		ask('cursor', from.cursor);
	}
	const response = await fetch(url, { signal, headers: stack.headers });
	const text = await response.text();
	const header = (name: string): string | undefined => response.headers.get(`electric-${name}`) ?? undefined;
	return {
		status: response.status,
		body: text === '' ? [] : JSON.parse(text),
		next: { handle: header('handle'), offset: header('offset'), cursor: header('cursor') },
	};
}

/**
 * A row the feed holds. Under a rule with subqueries Electric says why it is held: `active` is each of the rule's
 * conditions, true or false for this row, and `tags` has one entry per "or" arm of the rule, `/`-separated by condition:
 * empty where the arm doesn't need the condition. The row stays while one arm has every condition it needs.
 */
interface HeldRow {
	readonly id: string;
	/** What Electric sent of it, by column. An update brings only what changed. */
	readonly row: ElectricRow;
	readonly tags: readonly string[];
	readonly active: boolean[];
}

const isHeld = ({ tags, active }: HeldRow): boolean =>
	tags.length === 0 || tags.some((tag) => tag.split('/').every((needs, pos) => needs === '' || active[pos] === true));

/** A row as Electric sends one: text by SQL column. */
export type ElectricRow = Readonly<Record<string, string | null>>;
/** A row's name, from the columns Electric sent of it. Every message of a row carries its primary key. */
export type NameRow = (row: ElectricRow) => string;
const byId: NameRow = (row) => row.id!;

/** An open feed, as a browser holds one. */
export class Feed {
	readonly #stack: FeedSource;
	readonly #nameRow: NameRow;
	readonly #rows = new Map<string, HeldRow>();
	#at: FeedPosition = FROM_THE_START;
	#refetches = 0;
	#seen = 0n;

	private constructor(
		stack: FeedSource,
		readonly rule: FeedRule | null,
		nameRow: NameRow,
	) {
		this.#stack = stack;
		this.#nameRow = nameRow;
	}

	/** Opens the feed and reads it to "up to date". */
	static async open(stack: FeedSource, rule: FeedRule | null, nameRow: NameRow = byId): Promise<Feed> {
		const feed = new Feed(stack, rule, nameRow);
		await feed.catchUp();
		return feed;
	}

	/** The names of the rows held, sorted. Whole only at "up to date", which is where every read below stops. */
	ids(): string[] {
		return [...this.#rows.values()].map((row) => row.id).sort();
	}

	/** The rows held, whole, by name. */
	rows(): Map<string, ElectricRow> {
		return new Map([...this.#rows.values()].map(({ id, row }) => [id, row]));
	}

	/** Where the feed was read to. Its `handle` is Electric's name for the feed: the same rule gets the same one. */
	get position(): FeedPosition {
		return this.#at;
	}

	/** How many times Electric told this feed to drop what it held and start over. */
	get refetches(): number {
		return this.#refetches;
	}

	/** How far into the database's log the feed was at its last "up to date". */
	get seen(): bigint {
		return this.#seen;
	}

	/** Reads what Electric has now, to "up to date", without waiting for more. */
	async catchUp(): Promise<void> {
		while (!(await this.#read())) {
			// Not there yet: the snapshot, or a log in several pieces.
		}
	}

	/** Reads on, live, until `there` holds at an "up to date". False when it doesn't within `ms`. */
	async follow(there: () => boolean, ms = 10_000): Promise<boolean> {
		const signal = AbortSignal.timeout(ms);
		let upToDate = true;
		while (!(upToDate && there())) {
			try {
				upToDate = await this.#read({ live: upToDate, signal });
			} catch (error) {
				if (signal.aborted) return false;
				throw error;
			}
		}
		return true;
	}

	/** Reads on until the feed is as far into the database's log as `lsn`. */
	async readPast(lsn: bigint, ms = 10_000): Promise<void> {
		for (const giveUp = Date.now() + ms; this.#seen < lsn; await Bun.sleep(20)) {
			if (Date.now() > giveUp) throw new Error(`the feed is at ${this.#seen} after ${ms} ms, short of ${lsn}`);
			await this.catchUp();
		}
	}

	/** One request. Says whether it ended at "up to date". */
	async #read(how: { live?: boolean; signal?: AbortSignal } = {}): Promise<boolean> {
		const { status, body, next } = await askElectric(this.#stack, this.rule, this.#at, how);
		if (status === 409) {
			// The feed was dropped. Nothing held is known to be right any more.
			this.#rows.clear();
			this.#refetches += 1;
			this.#at = { ...FROM_THE_START, handle: next.handle };
			return false;
		}
		// A live request that no change answered in time: still up to date.
		if (status === 204) return true;
		if (status !== 200) throw new Error(`Electric refused ${JSON.stringify(this.rule)}: ${status} ${JSON.stringify(body)}`);
		this.#at = { handle: next.handle, offset: next.offset ?? this.#at.offset, cursor: next.cursor ?? this.#at.cursor };
		let upToDate = false;
		for (const message of body as ElectricMessage[]) upToDate = this.#apply(message) || upToDate;
		return upToDate;
	}

	/** Applies one message. Says whether it is "up to date". */
	#apply(message: ElectricMessage): boolean {
		const { headers, key, value } = message;
		const kind = headers.operation ?? headers.control ?? headers.event;
		switch (kind) {
			case 'insert':
			case 'update': {
				// An update carries the primary key and what changed; an insert, the whole row.
				const held = kind === 'update' ? this.#rows.get(key!) : undefined;
				const kept = held?.tags.filter((tag) => !headers.removed_tags?.includes(tag)) ?? [];
				const row = { ...held?.row, ...value! };
				this.#rows.set(key!, {
					id: this.#nameRow(row),
					row,
					tags: [...new Set([...kept, ...(headers.tags ?? [])])],
					active: [...(headers.active_conditions ?? held?.active ?? [])],
				});
				return false;
			}
			case 'delete':
				this.#rows.delete(key!);
				return false;
			case 'move-in':
			case 'move-out':
				// A row a subquery reads came or went: the condition turns for every row held because of it. The rows a move
				// brings that this feed didn't hold follow as inserts.
				for (const [rowKey, row] of this.#rows) {
					for (const { pos, value: hash } of headers.patterns ?? []) {
						if (row.tags.some((tag) => tag.split('/')[pos] === hash)) row.active[pos] = kind === 'move-in';
					}
					if (!isHeld(row)) this.#rows.delete(rowKey);
				}
				return false;
			case 'snapshot-end':
				return false;
			case 'up-to-date':
				this.#seen = BigInt(headers.global_last_seen_lsn ?? 0);
				return true;
			default:
				throw new Error(`a message this reader doesn't know: ${JSON.stringify(message)}`);
		}
	}
}
