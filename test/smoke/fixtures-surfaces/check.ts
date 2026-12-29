/**
 * Each surface's generated run (`integrations` module), three times on Postgres, over records that hold every key of the
 * package's canonical type (`records.ts`). The generated sink writes only the entity's columns: the other keys are told of
 * once a run, and the run goes on. Copied into the generated project; exit 1 names everything that is wrong.
 */
import { isDeepStrictEqual } from 'node:util';
import { Pool } from 'pg';
import { composeApp } from './compose';
import { setLoggerFactory } from './shared/logger';
import { accounts, emails, meetings, messages, transcripts } from './records';

const warnings: string[] = [];
setLoggerFactory(() => ({
	debug: () => {},
	log: () => {},
	warn: (message) => void warnings.push(String(message)),
	error: (message) => console.error(message),
}));

type Source = Record<string, unknown> & { externalId: string };

interface Surface {
	readonly entity: string;
	readonly table: string;
	readonly provider: string;
	readonly records: Source[];
	/** The keys of the record that are columns of the entity, each with its column. */
	readonly written: Record<string, string>;
	/** The other keys, but `externalId`: the sink doesn't write them. */
	readonly unwritten: string[];
	/** The key the third run changes. */
	readonly change: string;
	readonly run: (input: never) => Promise<{ runId: string; status: string; error?: string | null }>;
}

const app = composeApp();
await app.start();
const runs = app.module('integrations');
const db = new Pool({ connectionString: process.env.DATABASE_URL });

const SURFACES: Surface[] = [
	{
		entity: 'account',
		table: 'accounts',
		provider: 'rolodex',
		records: accounts,
		written: { name: 'name', industry: 'industry', employees: 'employees', tags: 'tags' },
		unwritten: [],
		change: 'name',
		run: (input) => runs.crm.account.rolodex.execute(input),
	},
	{
		entity: 'meeting',
		table: 'meetings',
		provider: 'almanac',
		records: meetings,
		written: { title: 'title', startAt: 'start_at', endAt: 'end_at', location: 'location', attendeeEmails: 'attendee_emails' },
		unwritten: ['description', 'organizerEmail', 'status'],
		change: 'title',
		run: (input) => runs.calendar.meeting.almanac.execute(input),
	},
	{
		entity: 'email',
		table: 'emails',
		provider: 'postbox',
		records: emails,
		written: { subject: 'subject', fromEmail: 'from_email', receivedAt: 'received_at', toEmails: 'to_emails', labels: 'labels', isRead: 'is_read' },
		unwritten: ['threadId', 'messageId', 'fromName', 'ccEmails', 'snippet', 'bodyText', 'bodyHtml', 'isStarred', 'sentAt'],
		change: 'subject',
		run: (input) => runs.mail.email.postbox.execute(input),
	},
	{
		entity: 'transcript',
		table: 'transcripts',
		provider: 'scribe',
		records: transcripts,
		written: { title: 'title', fullText: 'full_text', occurredAt: 'occurred_at', duration: 'duration', segments: 'segments', attendeeEmails: 'attendee_emails' },
		unwritten: ['meetingExternalId', 'language', 'summary', 'organizerEmail', 'externalLink'],
		change: 'title',
		run: (input) => runs.transcript.transcript.scribe.execute(input),
	},
	{
		entity: 'message',
		table: 'messages',
		provider: 'chatter',
		records: messages,
		written: {
			text: 'text',
			authorEmail: 'author_email',
			occurredAt: 'occurred_at',
			channelExternalId: 'channel_external_id',
			mentionExternalIds: 'mention_external_ids',
			reactions: 'reactions',
			files: 'files',
			editedAt: 'edited_at',
		},
		unwritten: ['authorExternalId', 'threadExternalId', 'subtype', 'deletedAt', 'visibility', 'isAppAuthored'],
		change: 'text',
		run: (input) => runs.messaging.message.chatter.execute(input),
	},
];

const wrong: string[] = [];
let checked = 0;
const holds = (what: string, got: unknown, expected: unknown) => {
	checked += 1;
	// As JSON: a moment is its text and a member left undefined is no member. A `json` column's keys come back in any order.
	const [a, b] = [got, expected].map((v) => JSON.parse(JSON.stringify(v ?? null)));
	if (!isDeepStrictEqual(a, b)) wrong.push(`${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
};
const rows = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as Record<string, any>[];

for (const surface of SURFACES) {
	const { entity, table, records, written, unwritten } = surface;
	for (const record of records) {
		holds(`${entity}: the keys of ${record.externalId}`, Object.keys(record).sort(), ['externalId', ...Object.keys(written), ...unwritten].sort());
	}
	const [subscription] = await rows(
		`insert into integration_subscriptions (connection_id, adapter, domain, external_ref) values ($1, $2, $3, $1) returning id`,
		[`connection-${entity}`, surface.provider, entity],
	);

	/** One run: what it said, what it did to each record, the events it sent and the warnings it logged. */
	const run = async (name: string) => {
		const seen = new Set((await rows('select id from domain_events')).map((e) => e.id));
		warnings.length = 0;
		const result = await surface.run({
			subscription: { id: subscription!.id, domain: entity, externalRef: `connection-${entity}` },
			userId: 'system',
			provider: surface.provider,
			direction: 'inbound',
			action: 'poll',
			tenantId: null,
		} as never);
		holds(`${entity}, ${name} run: status`, [result.status, result.error ?? null], ['success', null]);
		const items = await rows(
			'select external_id, operation, changed_fields from integration_run_items where integration_run_id = $1 order by external_id',
			[result.runId],
		);
		const events = (await rows('select id, type from domain_events')).filter((e) => !seen.has(e.id)).map((e) => e.type);

		holds(`${entity}, ${name} run: warnings`, warnings.length, unwritten.length > 0 ? 1 : 0);
		const said = warnings.join('\n');
		const named = (key: string) => new RegExp(`\\b${key}\\b`).test(said);
		holds(`${entity}, ${name} run: keys the warning leaves out`, unwritten.filter((key) => !named(key)), []);
		holds(`${entity}, ${name} run: written keys the warning names`, ['externalId', ...Object.keys(written)].filter(named), []);
		return { items, events };
	};

	/** The table: each record's columns, and `xmin`, which any write to the row moves. */
	const stored = () => rows(`select external_id, xmin::text as version, ${Object.values(written).join(', ')} from ${table} order by external_id`);
	const columns = (row: Record<string, unknown>) => ['external_id', ...Object.values(written)].map((c) => row[c]);
	const sent = () => records.map((r) => [r.externalId, ...Object.keys(written).map((key) => r[key])]);

	const first = await run('first');
	const created = await stored();
	holds(`${entity}, first run: rows`, created.map(columns), sent());
	holds(`${entity}, first run: operations`, first.items.map((i) => i.operation), records.map(() => 'created'));
	holds(`${entity}, first run: events`, first.events, records.map(() => `${entity}_created`));

	const second = await run('second');
	holds(`${entity}, second run: operations`, second.items.map((i) => i.operation), records.map(() => 'noop'));
	holds(`${entity}, second run: events`, second.events, []);
	holds(`${entity}, second run: rows`, await stored(), created);

	records[1] = { ...records[1]!, [surface.change]: 'mended' };
	const third = await run('third');
	const after = await stored();
	holds(`${entity}, third run: rows`, after.map(columns), sent());
	holds(`${entity}, third run: operations`, third.items.map((i) => i.operation), ['noop', 'updated', 'noop']);
	holds(`${entity}, third run: changed fields`, third.items.map((i) => Object.keys(i.changed_fields ?? {})), [[], [surface.change], []]);
	holds(`${entity}, third run: events`, third.events, [`${entity}_edited`]);
	holds(`${entity}, third run: rows written`, after.map((row, i) => row.version !== created[i]?.version), [false, true, false]);

	// A message that carries `deletedAt` was deleted at the source: the adapter scaffold's `isDeleted` makes it a delete.
	if (entity === 'message') {
		records[2] = { ...records[2]!, deletedAt: records[2]!.editedAt };
		const fourth = await run('fourth');
		holds(`${entity}, fourth run: operations`, fourth.items.map((i) => i.operation), ['noop', 'noop', 'deleted']);
		holds(`${entity}, fourth run: events`, fourth.events, [`${entity}_deleted`]);
		holds(`${entity}, fourth run: rows`, (await stored()).map((row) => row.external_id), [records[0]!.externalId, records[1]!.externalId]);
	}

	console.log(`${entity} (${surface.provider}): ${after.length} rows`);
}

await db.end();
await app.stop();
if (wrong.length > 0) {
	console.error(`${wrong.length} of ${checked} checks are wrong:\n  ${wrong.join('\n  ')}`);
	process.exit(1);
}
console.log(`${checked} checks hold`);
