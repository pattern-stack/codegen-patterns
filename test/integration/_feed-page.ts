/**
 * A page that holds some feeds, for `feeds-leave-the-page`: run by that suite in a folder of its own, where the packages a
 * generated frontend installs are. It opens each feed with the collection those packages make, reads it through a live
 * query as a component does, and says over IPC which rows it holds.
 */
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { createCollection, createLiveQueryCollection } from '@tanstack/react-db';

interface PageFeed {
	table: string;
	where: string | null;
	params: Record<string, string>;
	/** The columns that name a row. */
	key: string[];
}

const { url, feeds } = JSON.parse(process.argv[2]!) as { url: string; feeds: Record<string, PageFeed> };

const held = new Map<string, () => string[]>();
await Promise.all(
	Object.entries(feeds).map(async ([name, { table, where, params, key }]) => {
		const nameOf = (row: Record<string, string>): string => key.map((column) => row[column]).join(':');
		const collection = createCollection(
			electricCollectionOptions<Record<string, string>>({
				id: name,
				getKey: nameOf,
				shapeOptions: { url, params: { table, ...(where !== null && { where, params }) } },
			}),
		);
		const rows = createLiveQueryCollection({ query: (q) => q.from({ row: collection }), startSync: true });
		await rows.preload();
		held.set(name, () => [...rows.values()].map((row) => nameOf(row as Record<string, string>)).sort());
	}),
);

process.on('message', () => process.send!({ rows: Object.fromEntries([...held].map(([name, rows]) => [name, rows()])) }));
process.send!({ ready: true });
