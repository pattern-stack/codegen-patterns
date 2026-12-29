/**
 * The tenant's own table over HTTP (TEN-2, `docs/specs/TEN-2.md`): an app's own `household`, `member`, `room` (a part) and
 * `gift` (a row that may name another household). Ann and Bob each have a household, and each tries the other's, by every way
 * in. Each answer is stated here, because two apps that are both open agree; the runner then compares the two apps' answers.
 *
 * It starts with a new person's first minute, by the code the guide shows (`usage/households/`): both apps are signed in to by it.
 */
import type { Answer } from '../_parity-diff';
import { answers, idOf, type AppDatabase, type Resident, type Send } from './requests';
import { firstMinute } from './usage/households/first-minute';

const [ANN, BOB] = ['11111111-0000-4000-8000-0000000000a1', '22222222-0000-4000-8000-0000000000b2'];

/** One of the two, in their household, and what the other has. */
interface Side {
	readonly who: 'Ann' | 'Bob';
	readonly me: Resident & { household: string };
	readonly mine: { readonly name: string; readonly slug: string; readonly room: string; readonly gift: string };
	/** The words no answer to somebody else may hold. */
	readonly secrets: readonly string[];
}

const fail = (what: string, got: unknown): never => {
	throw new Error(`households: ${what}: ${JSON.stringify(got)}`);
};
const same = (what: string, got: unknown, expected: unknown): void => {
	if (JSON.stringify(got) !== JSON.stringify(expected)) fail(`${what}, not ${JSON.stringify(expected)}`, got);
};
const itemsOf = ({ body }: Answer): Record<string, unknown>[] => (body as { items: Record<string, unknown>[] }).items;
const codeOf = ({ body }: Answer): unknown => (body as { code?: string } | null)?.code;

/** Everything of one household, as the database has it. */
const rowsOf = async ({ sql }: AppDatabase, { me }: Side): Promise<string> =>
	JSON.stringify([
		await sql(`SELECT * FROM households WHERE id = '${me.household}'`),
		await sql(`SELECT * FROM members WHERE household_id = '${me.household}' ORDER BY id`),
		await sql(`SELECT * FROM rooms WHERE household_id = '${me.household}' ORDER BY id`),
		await sql(`SELECT * FROM gifts WHERE household_id = '${me.household}' ORDER BY id`),
	]);

/** Both apps, over HTTP: returns the two sides, for the ways in that Hono alone has. */
export async function households(send: Send, db: AppDatabase, api: string): Promise<[Side, Side]> {
	const stated = async (status: number, ...request: Parameters<Send>): Promise<Answer> => {
		const answer = await send(...request);
		answers(status, answer, request[0]);
		return answer;
	};
	const refused = async (status: number, code: string, ...request: Parameters<Send>): Promise<void> => {
		const answer = await stated(status, ...request);
		same(`'${request[0]}' says`, codeOf(answer), code);
	};

	// A new person's first minute, as the guide has it.
	const first = await firstMinute(api, { 'x-user': ANN });
	const ann = { user: ANN, household: first.made.id as string };
	same('Ann has none at first', first.none, []);
	same('she reads the one she made', first.household.name, 'The Smiths');
	same('she is its first member', first.members.items.map((m: Record<string, unknown>) => [m.userId, m.role, m.householdId]), [[ANN, 'owner', ann.household]]);
	same('and it is on her list', first.mine.map((h: { id: string }) => h.id), [ann.household]);

	const bobs = idOf(await stated(201, 'Bob makes a household', 'POST', '/my/households', { json: { name: 'The Joneses', slug: 'joneses' } }, { user: BOB }), 'Bob makes a household');
	const bob = { user: BOB, household: bobs };
	const made = await db.recorded('events: two households, each with its first member', ['household.created', 'household.created', 'member.created', 'member.created']);
	same("each event is the new household's own", made.map((e) => e.tenant_id).sort(), [ann.household, ann.household, bobs, bobs].sort());

	// Signed in, and in no household: nothing is a tenant's to give.
	const newcomer = { user: ANN };
	await refused(400, 'workspace_required', 'households, naming none', 'GET', '/households', undefined, newcomer);
	await refused(403, 'not_granted', 'a new household by the generated route, naming none', 'POST', '/households', { json: { name: 'x', slug: 'x' } }, newcomer);
	await stated(400, 'a household with no name is 400', 'POST', '/my/households', { json: { slug: 'nameless' } }, newcomer);
	await refused(401, 'unauthenticated', 'a new household for nobody', 'POST', '/my/households', { json: { name: 'x', slug: 'x' } }, null);
	await refused(401, 'unauthenticated', 'my households for nobody', 'GET', '/my/households', undefined, null);
	// The slug is one over all households. The refused create leaves nothing behind: no member row, so no household on her list.
	await refused(409, 'unique_violation', 'a household whose slug is taken', 'POST', '/my/households', { json: { name: 'Mine now', slug: 'joneses' } }, newcomer);
	same('a refused create leaves her list as it was', ((await stated(200, "Ann's list after it", 'GET', '/my/households', undefined, newcomer)).body as unknown[]).length, 1);

	const furnish = async (who: Side['who'], me: Side['me'], other: string, name: string, slug: string): Promise<Side> => {
		const room = idOf(await stated(201, `${who} adds a room`, 'POST', '/rooms', { json: { name: `the ${slug} attic`, householdId: me.household } }, me), 'a room');
		const gift = idOf(await stated(201, `${who} notes a gift to the other household`, 'POST', '/gifts', { json: { title: `from the ${slug}`, toHouseholdId: other } }, me), 'a gift');
		return { who, me, mine: { name, slug, room, gift }, secrets: [name, slug] };
	};
	const sides: [Side, Side] = [await furnish('Ann', ann, bob.household, 'The Smiths', 'smiths'), await furnish('Bob', bob, ann.household, 'The Joneses', 'joneses')];

	for (const [mine, theirs] of [sides, [sides[1], sides[0]]] as const) {
		const { who, me } = mine;
		const other = theirs.me.household;
		const before = await rowsOf(db, theirs);
		const at = (what: string) => `${who}: ${what}`;

		// Reads.
		const listed = await stated(200, at('list households'), 'GET', '/households', undefined, me);
		same(at('the list has one'), [itemsOf(listed).map((h) => h.id), (listed.body as { total: number }).total], [[me.household], 1]);
		same(at('a search finds'), itemsOf(await stated(200, at('search for its own'), 'GET', `/households/search?slug=${mine.mine.slug}`, undefined, me)).length, 1);
		same(at("a search for the other's finds"), itemsOf(await stated(200, at("search for the other's"), 'GET', `/households/search?slug=${theirs.mine.slug}`, undefined, me)).length, 0);
		same(at('a search by a word both have finds'), itemsOf(await stated(200, at('search for a word both have'), 'GET', '/households/search?search=The', undefined, me)).length, 1);
		await stated(200, at('get its own'), 'GET', `/households/${me.household}`, undefined, me);
		await stated(404, at("get the other's"), 'GET', `/households/${other}`, undefined, me);
		same(at('the rooms are'), itemsOf(await stated(200, at('list rooms'), 'GET', '/rooms', undefined, me)).map((r) => r.id), [mine.mine.room]);
		await stated(404, at("get a room of the other's"), 'GET', `/rooms/${theirs.mine.room}`, undefined, me);
		same(at('the members are'), itemsOf(await stated(200, at('list members'), 'GET', '/members', undefined, me)).map((m) => m.userId), [me.user]);

		// From another row, whose key is the caller's to read and whose household isn't.
		for (const [step, path] of [
			['a gift', `/gifts/${mine.mine.gift}`],
			['a gift, with both households', `/gifts/${mine.mine.gift}?include=household,toHousehold`],
			['gifts, with both households', '/gifts?include=household,toHousehold'],
		] as const) {
			const answer = await stated(200, at(step), 'GET', path, undefined, me);
			const gift = (path.startsWith('/gifts?') ? itemsOf(answer)[0] : answer.body) as { toHouseholdId: string; toHousehold: unknown; household: { id: string } };
			same(at(`${step}: the other's`), [gift.toHouseholdId, gift.toHousehold], [other, null]);
			same(at(`${step}: its own`), gift.household.id, me.household);
			for (const secret of theirs.secrets) if (JSON.stringify(answer.body).includes(secret)) fail(at(`${step} tells '${secret}'`), answer.body);
		}

		// Writes, by id.
		await stated(404, at("rename the other's"), 'PATCH', `/households/${other}`, { json: { name: 'Mine now' } }, me);
		await stated(404, at("delete the other's"), 'DELETE', `/households/${other}`, undefined, me);
		await stated(404, at("rename a room of the other's"), 'PATCH', `/rooms/${theirs.mine.room}`, { json: { name: 'Mine now' } }, me);
		await stated(404, at("delete a room of the other's"), 'DELETE', `/rooms/${theirs.mine.room}`, undefined, me);
		await refused(422, 'foreign_key_violation', at("add a room to the other's"), 'POST', '/rooms', { json: { name: 'x', householdId: other } }, me);
		await refused(422, 'foreign_key_violation', at("move a room to the other's"), 'PATCH', `/rooms/${mine.mine.room}`, { json: { householdId: other } }, me);
		// The tenant in the body is a key no route takes: neither the household's own id nor a row's household.
		await stated(400, at("send the other's id in the body of its own"), 'PATCH', `/households/${me.household}`, { json: { id: other, name: 'x' } }, me);
		await stated(400, at("make a household with the other's id"), 'POST', '/households', { json: { id: other, name: 'x', slug: `${mine.mine.slug}-x` } }, me);
		await stated(400, at("make a gift of the other's"), 'POST', '/gifts', { json: { title: 'x', householdId: other } }, me);
		await stated(400, at("move a gift to the other's"), 'PATCH', `/gifts/${mine.mine.gift}`, { json: { householdId: other } }, me);
		await refused(409, 'unique_violation', at("take the other's slug"), 'PATCH', `/households/${me.household}`, { json: { slug: theirs.mine.slug } }, me);

		// By the natural key, and a restore: the app's own routes, since no generated one does either.
		same(at("an upsert onto the other's says"), (await stated(200, at("upsert by the other's slug"), 'POST', '/tries/upsert', { json: { name: 'Mine now', slug: theirs.mine.slug } }, me)).body, { refused: 'OutOfScopeWriteError' });
		const own = (await stated(200, at('upsert by its own slug'), 'POST', '/tries/upsert', { json: { name: mine.mine.name, slug: mine.mine.slug } }, me)).body as { row: { id: string }; created: boolean };
		same(at('an upsert onto its own'), [own.row.id, own.created], [me.household, false]);

		// Saying the other's household in the header is saying nothing: they are no member of it.
		await refused(400, 'workspace_required', at("name the other's household, and list"), 'GET', '/households', undefined, { user: me.user, household: other });
		await refused(400, 'workspace_required', at("name the other's household, and get it"), 'GET', `/households/${other}`, undefined, { user: me.user, household: other });
		await refused(403, 'not_granted', at("name the other's household, and rename it"), 'PATCH', `/households/${other}`, { json: { name: 'Mine now' } }, { user: me.user, household: other });

		if ((await rowsOf(db, theirs)) !== before) fail(at("the other's rows changed"), { before, after: await rowsOf(db, theirs) });

		// A deleted one: gone with its rooms, back by its own member alone.
		await db.sql(`UPDATE households SET deleted_at = now() WHERE id = '${other}'`);
		same(at("a restore of the other's"), (await stated(200, at("restore the other's"), 'POST', '/tries/restore', { json: { id: other } }, me)).body, { restored: null });
		await stated(404, at("the other, in their deleted household"), 'GET', `/households/${other}`, undefined, theirs.me);
		await stated(404, at('and a room of it'), 'GET', `/rooms/${theirs.mine.room}`, undefined, theirs.me);
		const restored = (await stated(200, at('the other restores it'), 'POST', '/tries/restore', { json: { id: other } }, theirs.me)).body as { restored: { id: string } | null };
		same(at('the other has it back'), restored.restored?.id, other);
		await stated(200, at('and its room'), 'GET', `/rooms/${theirs.mine.room}`, undefined, theirs.me);

		// Its feeds ask Electric for its own rows: the made-up Electric answers with what it was asked.
		for (const feed of ['households', 'rooms', 'gifts']) {
			const asked = await stated(200, at(`the feed of ${feed}`), 'GET', `/sync/shape?feed=${feed}&offset=-1`, undefined, me);
			const { where, params } = asked.body as { where: string | null; params: string[] };
			if (where === null || !params.includes(me.household) || params.includes(other)) fail(at(`the feed of ${feed} asked for`), asked.body);
		}
	}

	// Made with a household named, by the generated route: a new one of nobody's, and no way into it. (With none named: `requests.ts`.)
	await db.recorded('events: what the two sides did', [
		...['room.created', 'gift.created'].flatMap((type) => [type, type]),
		...(await updatesOf(db)),
	]);
	const extra = idOf(await stated(201, 'Ann makes another, from hers', 'POST', '/households', { json: { name: 'The cabin', slug: 'cabin' } }, ann), 'another household');
	await stated(404, 'and reads it from hers', 'GET', `/households/${extra}`, undefined, ann);
	same("its event is the new household's", (await db.recorded('events: the other household', ['household.created'])).map((e) => e.tenant_id), [extra]);

	// Ann in two, then in one again.
	const added = idOf(await stated(201, 'Bob adds Ann', 'POST', '/members', { json: { userId: ANN, role: 'member' } }, bob), 'a member');
	const annAtBobs = { user: ANN, household: bob.household };
	const inTwo = (await stated(200, "Ann's list, in two", 'GET', '/my/households', undefined, newcomer)).body as { id: string }[];
	same('Ann is in two', inTwo.map((h) => h.id).sort(), [ann.household, bob.household].sort());
	same("Ann, naming Bob's, reads", itemsOf(await stated(200, "Ann lists, naming Bob's", 'GET', '/households', undefined, annAtBobs)).map((h) => h.id), [bob.household]);
	same('Ann, naming hers, reads', itemsOf(await stated(200, 'Ann lists, naming hers', 'GET', '/households', undefined, ann)).map((h) => h.id), [ann.household]);
	const open = await stated(200, "Ann opens the feed of Bob's", 'GET', '/sync/shape?feed=households&offset=-1', undefined, annAtBobs);
	same("the feed is of Bob's", (open.body as { params: string[] }).params, [bob.household]);
	await db.sql(`DELETE FROM members WHERE id = '${added}'`);
	const goesOn = '/sync/shape?feed=households&offset=0_0&handle=made-up&live=true';
	await refused(400, 'workspace_required', 'the open feed, once she is removed', 'GET', goesOn, undefined, annAtBobs);
	await refused(400, 'workspace_required', "Bob's household, once she is removed", 'GET', `/households/${bob.household}`, undefined, annAtBobs);
	await stated(200, 'the same feed for Bob goes on', 'GET', goesOn, undefined, bob);
	await db.recorded('events: a member', ['member.created']);
	return sides;
}

/** What the upserts onto one's own row recorded: read, since the point here is whose they are. */
async function updatesOf({ sql }: AppDatabase): Promise<string[]> {
	return (await sql("SELECT type FROM domain_events WHERE type IN ('household.updated', 'household.field_changed')")).map((r) => String(r.type));
}

/** The ways in Hono alone has here: tRPC and MCP, as either of them on the other's rows. `ask` posts to the app as them. */
export async function otherWaysIn(ask: (path: string, as: Resident, json?: unknown) => Promise<{ status: number; text: string }>, db: AppDatabase, sides: readonly [Side, Side]): Promise<number> {
	let asked = 0;
	for (const [mine, theirs] of [sides, [sides[1], sides[0]]] as const) {
		const { who, me } = mine;
		const other = theirs.me.household;
		const before = await rowsOf(db, theirs);
		/** Every answer, a refusal too, says nothing that is the other's. */
		const answered = async (what: string, sent: ReturnType<typeof ask>, says: RegExp): Promise<void> => {
			const { status, text } = await sent;
			asked += 1;
			if (!says.test(text)) fail(`${who}, by ${what}: should say ${says}`, { status, text });
			for (const secret of [...theirs.secrets, 'Mine now']) if (text.includes(secret)) fail(`${who}, by ${what}, is told '${secret}'`, text);
		};
		const query = (path: string, input: object) => ask(`/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, me);
		const own = new RegExp(mine.mine.name);
		await answered('tRPC list', query('households.list', {}), own);
		await answered('tRPC search', query('households.search', { search: 'The' }), own);
		await answered("tRPC search for the other's", query('households.search', { slug: theirs.mine.slug }), /"items":\[\]/);
		await answered('tRPC find', query('households.find', { id: other }), /NOT_FOUND/);
		await answered('tRPC update', ask('/trpc/households.update', me, { id: other, name: 'x' }), /NOT_FOUND/);
		await answered('tRPC delete', ask('/trpc/households.delete', me, { id: other }), /NOT_FOUND/);
		await answered('tRPC find a room', query('rooms.find', { id: theirs.mine.room }), /NOT_FOUND/);
		await answered('tRPC find a gift, with the household it goes to', query('gifts.find', { id: mine.mine.gift, include: 'toHousehold' }), /"toHousehold":null/);

		const tool = (name: string, args: object) => ask('/mcp', me, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
		await answered('MCP find_records', tool('find_records', { entity: 'household' }), own);
		await answered('MCP get_record', tool('get_record', { entity: 'household', id: other }), /not-found/);
		await answered('MCP update_record', tool('update_record', { entity: 'household', id: other, values: { name: 'x' } }), /not-found/);
		await answered('MCP delete_record', tool('delete_record', { entity: 'household', id: other }), /not-found/);
		await answered('MCP get_record of a room', tool('get_record', { entity: 'room', id: theirs.mine.room }), /not-found/);
		if ((await rowsOf(db, theirs)) !== before) fail(`${who}: the other's rows changed by tRPC or MCP`, { before, after: await rowsOf(db, theirs) });
	}
	return asked;
}
