/**
 * A link's live feed is for whoever its own service gives the same rows (ACCESS-2c-2). The feeds and the links are derived apart
 * (`src/derived/sync/feeds.ts`, `src/derived/access/links.ts`), so what each says is held to the other here.
 */
import { describe, expect, it } from 'bun:test';

import { accessOf, junction } from '../access/_access';
import { baseOf, entity, kindOf, partOf, syncOf, type Doc } from './_sync';

const E: Doc = { sync: 'electric' };
const ofProject: Doc = { relationships: { project: { type: 'part_of', target: 'project', foreign_key: 'project_id', inverse: 'files' } } };

/** What opens the feed of the link between `ends`, and what its service asks for its list, each as the ways past and what each takes. */
async function saidOf(docs: Doc[], ends: [string, string]) {
	const sync = await syncOf(docs, {}, [ends]);
	expect(sync.issues).toEqual([]);
	const [link] = accessOf(docs, {}, [junction(...ends)]).links;
	const feed = sync.feeds.find((f) => f.entity === link!.name)!;
	return { feed: feed.readPermissions.map((way) => [way].flat()), service: link!.read };
}

describe("a link's feed opens on what its service asks for its list", () => {
	it("either end's read, where each end asks for one", async () => {
		const { feed, service } = await saidOf([entity('note', E), entity('tag', E)], ['note', 'tag']);
		expect(feed).toEqual([['note.read'], ['tag.read']]);
		expect(feed).toEqual(service);
	});

	it("an end that needs several needs them together: a kind that is told apart, of a base that is a part", async () => {
		const file = baseOf('file', ['image'], E, { ...ofProject, access: { grant_children_automatically: false } });
		const { feed, service } = await saidOf([entity('project', E), file, kindOf('image', 'file', E), entity('tag', E)], ['image', 'tag']);
		expect(feed).toEqual([['project.read', 'image.read'], ['tag.read']]);
		expect(feed).toEqual(service);
	});

	it("two parts of one owner: that owner's, once", async () => {
		const { feed, service } = await saidOf([entity('project', E), partOf('task', 'project', E), partOf('label', 'project', E)], ['label', 'task']);
		expect(feed).toEqual([['project.read']]);
		expect(feed).toEqual(service);
	});
});
