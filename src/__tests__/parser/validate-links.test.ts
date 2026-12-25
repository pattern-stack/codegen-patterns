/**
 * A link's own rules over the whole set (PART-3), beside the parts' and the families'. Each is a warning, because an app may
 * mean it, and nothing that generated before may stop generating for one:
 *
 *   - a link between a user's own row and a user, keyed by the very column its `user_tracking` fills. Every link then names
 *     whoever made it, so it can never say whom the row is shared with;
 *   - a link whose end is a tenant's or one user's, and which isn't scoped so itself. Whoever lists it learns which rows
 *     belong together.
 *
 * Only what `linkEdgesOf` calls a link is looked at: a message keyed by its user, its mailbox and its id is none.
 */
import { describe, expect, it } from 'bun:test';

import { transformToEntity } from '../../parser/load-entities';
import { validateLinks } from '../../parser/validate-links';
import { validateParts } from '../../parser/validate-parts';
import { validateVersions } from '../../parser/validate-versions';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

type Doc = Record<string, any>;
const TENANCY = { tenancyColumn: 'tenant_id' };
const parsed = (def: Doc) =>
	transformToEntity({ success: true, definition: EntityDefinitionSchema.parse({ fields: {}, ...def }), filePath: `${def.entity.name}.yaml` }, '');
const entity = (name: string, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, ...extra });
const to = (target: string, foreign_key = `${target}_id`, type = 'belongs_to') => ({ type, target, foreign_key });
const link = (name: string, relationships: Doc, extra: Doc = {}): Doc =>
	entity(name, {
		relationships,
		unique_indexes: [{ fields: Object.values(relationships).map((r: Doc) => r.foreign_key), natural_key: true }],
		...extra,
	});
const check = (...docs: Doc[]) =>
	validateLinks(docs.map(parsed), TENANCY).map(({ severity, entity: name, message }) => ({ severity, entity: name, message }));

const OWN = { behaviors: ['user_tracking'] };
const USER = entity('user');
const TOPIC = entity('topic');
const MEMO = entity('memo', OWN);
const COMPANY = entity('company', { tenant_scoped: true });

/** The two ways out of a user on `user_id`, as every warning that needs them says them. */
const WAYS_OUT =
	"If it is for another 'user', give that end a key of its own: relationship 'with_user' with 'foreign_key: with_user_id', and 'with_user_id' in " +
	"the natural key. If it is its maker's own, take 'user_id' out of the natural key.";

describe('a link on the column its own user_tracking stamps', () => {
	it('is warned of between a user’s own row and a user, with both ways out', () => {
		expect(check(MEMO, USER, link('memo_user', { memo: to('memo'), user: to('user') }, OWN))).toEqual([
			{
				severity: 'warning',
				entity: 'memo_user',
				message:
					"'memo_user' links 'memo', a row of one user's own, to 'user' by 'user_id', which its 'user_tracking' fills with whoever makes " +
					`the link: a request can't name another 'user'. ${WAYS_OUT}`,
			},
		]);
	});
	it('and for a row that is a user’s through its base or its owner', () => {
		const card = { ...entity('card', OWN), discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['photo'], required: true } } };
		const page = entity('page', { relationships: { memo: { ...to('memo', 'memo_id', 'part_of'), inverse: 'pages' } } });
		for (const [end, ...set] of [[entity('photo', { inherits: 'card' }), card], [page, MEMO]] as Doc[][]) {
			const name = end!.entity.name as string;
			const issues = check(end!, ...set, USER, link('share', { [name]: to(name), user: to('user') }, OWN));
			expect(issues.map((i) => i.severity)).toEqual(['warning']);
			expect(issues[0]!.message).toContain(WAYS_OUT);
		}
	});
	it('each way out ends it: a key of its own, or no user in the key', () => {
		expect(check(MEMO, USER, link('memo_user', { memo: to('memo'), with_user: to('user', 'with_user_id') }, OWN))).toEqual([]);
		const mine = entity('memo_mark', {
			...OWN,
			relationships: { memo: to('memo'), user: to('user') },
			unique_indexes: [{ fields: ['memo_id'], natural_key: true }],
		});
		expect(check(MEMO, USER, mine)).toEqual([]);
	});
	it('is what a bookmark means: a shared row, and whoever made the link', () => {
		expect(check(TOPIC, USER, link('bookmark', { user: to('user'), topic: to('topic') }, OWN))).toEqual([]);
	});
	it('says so beside a tenant scope the link leaves out', () => {
		const note = entity('note', { ...OWN, tenant_scoped: true });
		const issues = check(note, USER, link('note_user', { note: to('note'), user: to('user') }, OWN));
		expect(issues.map((i) => i.message.includes(WAYS_OUT))).toEqual([true, false]);
		expect(issues[1]!.message).toContain("Write 'tenant_scoped: true'");
	});
});

/** What an app keeps of its users' mailboxes. All of it generated before there was such a check, so nothing here may be refused. */
describe('an ordinary entity that holds a user and one of their rows', () => {
	const MAILBOX = entity('mailbox', { ...OWN, relationships: { user: to('user') } });
	const text = (name: string) => ({ [name]: { type: 'string', required: true } });
	const keyed = (name: string, mailbox: Doc, extra: Doc, ...key: string[]) =>
		entity(name, { ...OWN, relationships: { user: to('user'), mailbox }, unique_indexes: [{ fields: ['user_id', 'mailbox_id', ...key], natural_key: true }], ...extra });
	const MINE = to('mailbox');
	const PART = { ...to('mailbox', 'mailbox_id', 'part_of'), inverse: 'messages' };

	it('a message, a folder, and a message that is part of its mailbox: not a word', () => {
		expect(check(USER, MAILBOX, keyed('message', MINE, { fields: text('external_id') }, 'external_id'))).toEqual([]);
		expect(check(USER, MAILBOX, keyed('folder', MINE, { fields: text('path') }, 'path'))).toEqual([]);
		expect(check(USER, MAILBOX, keyed('message', PART, { fields: text('external_id') }, 'external_id'))).toEqual([]);
	});
	it('nor without the scope: only a link is asked for its ends’', () => {
		expect(check(USER, MAILBOX, keyed('message', MINE, { behaviors: [], fields: text('external_id') }, 'external_id'))).toEqual([]);
	});
	it('a read marker, whose key is the pair alone: a warning, whose second way out is its own', () => {
		const [issue, ...rest] = check(USER, MAILBOX, keyed('read_marker', MINE, { fields: { read_at: { type: 'datetime' } } }));
		expect(rest).toEqual([]);
		expect(issue).toMatchObject({ severity: 'warning', entity: 'read_marker' });
		expect(issue!.message).toContain("take 'user_id' out of the natural key");
	});
	it('a custom-field value table, which can’t be user_tracking at all', () => {
		const value = entity('field_value', {
			eav_value_table: true,
			eav_definition_table: 'field_definition',
			fields: { entity_type: { type: 'enum', choices: ['memo'], required: true }, since: { type: 'date', required: true } },
			relationships: { memo: to('memo', 'entity_id'), field_definition: to('field_definition') },
			unique_indexes: [{ fields: ['entity_type', 'entity_id', 'field_definition_id', 'since'], natural_key: true }],
		});
		expect(check(MEMO, entity('field_definition'), value)).toEqual([]);
	});
});

/** What a warning says to write has to pass the other rules, or an author goes round in a circle. */
describe('the advice, on a link that is part of something', () => {
	const part = (target: string, inverse: string) => ({ ...to(target, `${target}_id`, 'part_of'), inverse });
	const FORM = entity('form');
	const VERSION = entity('form_version', { relationships: { form: { ...to('form', 'form_id', 'version_of'), inverse: 'versions' } } });
	const QUESTION = entity('question', { relationships: { form_version: part('form_version', 'questions') } });
	const PERSON = entity('person', OWN);
	const onto = (extra: Doc = {}) => link('question_person', { question: part('question', 'people'), person: to('person') }, extra);
	const refused = (...docs: Doc[]) => [
		...validateParts(docs.map(parsed), TENANCY).map((i) => i.message),
		...validateVersions(docs.map(parsed), { junctions: [], ...TENANCY }).map((i) => i.message),
	];

	it('under a version, one user’s end is said of the version’s owner: the link can’t be user_tracking', () => {
		const [issue, ...rest] = check(FORM, VERSION, QUESTION, PERSON, onto());
		expect(rest).toEqual([]);
		expect(issue).toMatchObject({ severity: 'warning', entity: 'question_person' });
		expect(issue!.message).toContain("It is under the version 'form_version', which is one thing for everyone who can see its owner: write 'behaviors: [user_tracking]' on 'form'.");
		expect(refused(FORM, VERSION, QUESTION, PERSON, onto(OWN)).join()).toContain('user_tracking is refused under the version');
		const followed = [entity('form', OWN), VERSION, QUESTION, PERSON, onto()];
		expect([...refused(...followed), ...check(...followed)]).toEqual([]);
	});
	it('a tenant’s end is said of the link and its owner, which share one tenant', () => {
		const owned = (extra: Doc = {}) => link('topic_company', { topic: part('topic', 'companies'), company: to('company') }, extra);
		const [issue, ...rest] = check(COMPANY, TOPIC, owned());
		expect(rest).toEqual([]);
		expect(issue!.message).toContain(
			"write 'tenant_scoped: true' on 'topic_company' and 'topic', with 'tenant_id: { type: uuid, required: true }' in the fields of each",
		);
		expect(refused(COMPANY, TOPIC, owned({ tenant_scoped: true })).join()).toContain("a part shares its owner's tenant");
		const scoped = { tenant_scoped: true, fields: { tenant_id: { type: 'uuid', required: true } } };
		const followed = [COMPANY, entity('topic', scoped), owned(scoped)];
		expect([...refused(...followed), ...check(...followed)]).toEqual([]);
	});
});

describe('an end whose scope can’t be read', () => {
	const pair = (end: string) => link(`${end}_topic`, { [end]: to(end), topic: to('topic') });

	it('is one error on that end, in the words of what is wrong with it, not a stack', () => {
		const depot = entity('depot', { tenant_scoped: true, fields: { tenant_id: { type: 'integer', required: true } } });
		const issues = check(depot, TOPIC, pair('depot'), link('depot_tag', { depot: to('depot'), topic: to('topic') }));
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({ severity: 'error', entity: 'depot' });
		expect(issues[0]!.message).toContain("the link 'depot_topic' can't be checked against 'depot'");
		expect(issues[0]!.message).toContain('The tenant column must be a uuid');
	});
	it('and so is a pattern nothing registered', () => {
		const issues = check({ entity: { name: 'depot', plural: 'depots', pattern: 'Nope' } }, TOPIC, pair('depot'));
		expect(issues.map((i) => [i.severity, i.entity])).toEqual([['error', 'depot']]);
		expect(issues[0]!.message).toContain("pattern 'Nope', which is not registered");
	});
	it('an entity no link holds is not asked', () => {
		const depot = entity('depot', { tenant_scoped: true, fields: { tenant_id: { type: 'integer', required: true } } });
		expect(check(depot, TOPIC, entity('visit', { relationships: { depot: to('depot') } }))).toEqual([]);
	});
});

describe('a link that says less of who may read it than its ends do', () => {
	it('is warned of a tenant’s end, with the line to add', () => {
		const [issue, ...rest] = check(COMPANY, TOPIC, link('company_topic', { company: to('company'), topic: to('topic') }));
		expect(rest).toEqual([]);
		expect(issue).toMatchObject({ severity: 'warning', entity: 'company_topic' });
		expect(issue!.message).toContain("'company'");
		expect(issue!.message).toContain("'tenant_scoped: true'");
	});
	it('names an end’s own tenant column', () => {
		const depot = entity('depot', { tenant_scoped: { column: 'operator_id' } });
		expect(check(depot, TOPIC, link('depot_topic', { depot: to('depot'), topic: to('topic') }))[0]!.message).toContain(
			"'tenant_scoped: { column: operator_id }'",
		);
	});
	it('is warned of one user’s end, by itself, its base or its owner', () => {
		const page = entity('page', { relationships: { memo: { ...to('memo', 'memo_id', 'part_of'), inverse: 'pages' } } });
		for (const end of ['memo', 'page']) {
			const issues = check(MEMO, page, TOPIC, link('jot', { [end]: to(end), topic: to('topic') }));
			expect(issues.map((i) => i.severity)).toEqual(['warning']);
			expect(issues[0]!.message).toContain(`'${end}'`);
			expect(issues[0]!.message).toContain("'behaviors: [user_tracking]'");
		}
	});
	it('names the key a user needs at once, not only once the scope is there', () => {
		const [issue, ...rest] = check(MEMO, USER, link('memo_user', { memo: to('memo'), user: to('user') }));
		expect(rest).toEqual([]);
		expect(issue).toEqual({
			severity: 'warning',
			entity: 'memo_user',
			message:
				"'memo_user' links 'memo', whose rows are each one user's, and its own rows are not: every user that can list it sees which rows belong " +
				"together. Write 'behaviors: [user_tracking]' on 'memo_user'. That fills 'user_id' with whoever makes the link. " +
				WAYS_OUT,
		});
	});
	it('is warned of a family base whose kind follows a user’s own row', () => {
		const file = { ...entity('file'), discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['scan'], required: true } } };
		const scan = entity('scan', { inherits: 'file', relationships: { memo: { ...to('memo', 'memo_id', 'part_of'), inverse: 'scans' } } });
		expect(check(MEMO, file, scan, TOPIC, link('tagging', { file: to('file'), topic: to('topic') })).map((i) => i.severity)).toEqual(['warning']);
	});
	it('one warning per scope it lacks, naming every end that has it', () => {
		const issues = check(COMPANY, entity('note', { ...OWN, tenant_scoped: true }), link('company_note', { company: to('company'), note: to('note') }));
		expect(issues).toHaveLength(2);
		expect(issues[0]!.message).toContain("'company' and 'note'");
	});
	it('says nothing of a link scoped as its ends are, one that follows such an owner, or one between two shared rows', () => {
		expect(check(COMPANY, MEMO, link('a', { company: to('company'), memo: to('memo') }, { ...OWN, tenant_scoped: true }))).toEqual([]);
		expect(check(MEMO, TOPIC, link('b', { memo: { ...to('memo', 'memo_id', 'part_of'), inverse: 'topics' }, topic: to('topic') }))).toEqual([]);
		expect(check(TOPIC, USER, link('c', { topic: to('topic'), user: to('user') }))).toEqual([]);
	});
	it('says nothing of an entity that is no link, or of an end with no YAML', () => {
		expect(check(COMPANY, entity('invoice', { relationships: { company: to('company') } }))).toEqual([]);
		expect(check(TOPIC, link('d', { topic: to('topic'), gone: to('gone') }))).toEqual([]);
	});
});
