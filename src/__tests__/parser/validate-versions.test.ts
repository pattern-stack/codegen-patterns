/**
 * VERSION-1 — `version_of`: the kind's row, a version's columns, the tree under it (`versionTreesOf`), and every refusal
 * of `validateVersions`, each a clean set with one line changed.
 *
 * What the refusals protect against was seen on Postgres (docs/specs/VERSION-1.md, "What the probes showed"); the
 * accepted shapes run there too (`test/scaffold/tests/versions.test.ts`).
 */

import { describe, expect, it } from 'bun:test';

import { inheritanceCounterparts } from '../../parser/validate-inheritance';
import { validateParts } from '../../parser/validate-parts';
import { validateVersions } from '../../parser/validate-versions';
import { isVersionOf, ownsTarget, readWithOwner, RELATIONSHIP_KINDS, RELATIONSHIP_TYPES } from '../../schema/relationship-kinds';
import { VERSION_COLUMNS, versionTreesOf, versionTreeWith } from '../../schema/versions';
import { parseRaw, schemaIssues, type RawYaml } from './inheritance-family';

type Change = (raw: RawYaml) => void;
const entity = (name: string, plural: string, rest: RawYaml): RawYaml => ({ entity: { name, plural }, fields: {}, ...rest });
const belongsTo = (target: string, over: RawYaml = {}): RawYaml => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...over });

/** A form with versions: sections and questions in a version, a rule family under a question; topics are the form's own. */
const FORMS: Record<string, () => RawYaml> = {
	form: () => entity('form', 'forms', { fields: { title: { type: 'string', required: true } } }),
	topic: () =>
		entity('topic', 'topics', {
			fields: { name: { type: 'string', required: true } },
			relationships: { form: { type: 'part_of', target: 'form', foreign_key: 'form_id', inverse: 'topics' } },
		}),
	form_version: () =>
		entity('form_version', 'form_versions', {
			fields: { intro: { type: 'string', required: true } },
			relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' } },
		}),
	question: () =>
		entity('question', 'questions', {
			fields: { code: { type: 'string', required: true } },
			relationships: {
				form_version: { type: 'part_of', target: 'form_version', foreign_key: 'form_version_id', inverse: 'questions' },
				section: belongsTo('section', { on_delete: 'cascade' }),
			},
		}),
	section: () =>
		entity('section', 'sections', {
			fields: { title: { type: 'string', required: true } },
			relationships: { form_version: { type: 'part_of', target: 'form_version', foreign_key: 'form_version_id', inverse: 'sections' } },
		}),
	rule: () =>
		entity('rule', 'rules', {
			discriminator: 'kind',
			fields: { kind: { type: 'enum', choices: ['range', 'plain'], required: true } },
			relationships: { question: { type: 'part_of', target: 'question', foreign_key: 'question_id', inverse: 'rules' } },
		}),
	range_rule: () =>
		entity('range_rule', 'range_rules', { inherits: { base: 'rule', as: 'range' }, fields: { low: { type: 'integer', required: true } } }),
	author: () => entity('author', 'authors', { fields: { name: { type: 'string', required: true } } }),
};

function set(changes: Record<string, Change> = {}, extra: RawYaml[] = []) {
	const raws = Object.entries(FORMS).map(([name, make]) => {
		const raw = make();
		changes[name]?.(raw);
		return raw;
	});
	return [...raws, ...extra].map((r, i) => parseRaw(r, `${i}.yaml`));
}

function errors(changes: Record<string, Change> = {}, extra: RawYaml[] = [], junctions: Array<{ name: string; between: string[] }> = []): string[] {
	return validateVersions(set(changes, extra), { junctions }).map((i) => i.message);
}
const relationship = (name: string, rel: RawYaml): Change => (raw) => (raw.relationships = { ...raw.relationships, [name]: rel });

describe('version_of is a row of the relationship kinds', () => {
	it('is a part in every respect but three: it versions its owner, is left out of its whole read, and its key needs no index', () => {
		const { versions, readWithOwner: whole, indexedByDefault, ...rest } = RELATIONSHIP_KINDS.version_of;
		const { versions: _v, readWithOwner: _r, indexedByDefault: _i, ...part } = RELATIONSHIP_KINDS.part_of;
		expect(rest).toEqual(part);
		expect([versions, whole, indexedByDefault]).toEqual([true, false, false]);
		expect(RELATIONSHIP_TYPES.filter((type) => isVersionOf({ type }))).toEqual(['version_of']);
		expect(RELATIONSHIP_TYPES.filter((type) => readWithOwner({ type }))).toEqual(['part_of']);
		expect(ownsTarget({ type: 'version_of' })).toBe(true);
	});

	it("refuses what a part refuses, in its own name", () => {
		const issues = (over: RawYaml) => {
			const raw = FORMS.form_version!();
			Object.assign(raw.relationships.form, over);
			return schemaIssues(raw).join('\n');
		};
		expect(issues({ nullable: true })).toContain("a 'version_of' key is required, so 'nullable' cannot be set");
		expect(issues({ on_delete: 'restrict' })).toContain("a 'version_of' is always 'on_delete: cascade'");
		expect(issues({ through: 'x.y' })).toContain("'version_of' is a direct edge to the owner");
		expect(issues({ inverse: undefined })).toContain("a 'version_of' must name its 'inverse'");
	});

	it('follows the rules of a part across files: one owner, in the set', () => {
		const messages = validateParts(set({ form_version: relationship('form', { type: 'version_of', target: 'nowhere', foreign_key: 'form_id', inverse: 'versions' }) }), {
			tenancyColumn: 'tenant_id',
		}).map((i) => i.message);
		expect(messages.join('\n')).toContain("(version_of 'nowhere', key 'form_id'): there is no entity 'nowhere' in the set");
	});
});

describe('the tree under a version', () => {
	const treesOf = (changes: Record<string, Change> = {}) => {
		const raws = Object.entries(FORMS).map(([name, make]) => {
			const raw = make();
			changes[name]?.(raw);
			return raw;
		});
		// Declared in an order that is not the insert order, so the order comes from the references.
		return versionTreesOf(raws.reverse() as never);
	};

	it('holds the parts, their parts and the family children, each after the rows it points at', () => {
		const [tree] = treesOf();
		expect(tree).toMatchObject({ version: 'form_version', owner: 'form', ownerKey: 'form_id', cycle: null });
		expect(tree!.parts).toEqual([
			{ entity: 'section', key: 'form_version_id', of: 'form_version', refs: [] },
			{ entity: 'question', key: 'form_version_id', of: 'form_version', refs: [{ key: 'section_id', of: 'section' }] },
			{ entity: 'rule', key: 'question_id', of: 'question', refs: [] },
			{ entity: 'range_rule', key: 'id', of: 'rule', refs: [] },
		]);
	});

	it("lists every key into the tree but the one to the row above: a self-reference, a role's, a second one to the version", () => {
		const over = { on_delete: 'cascade', nullable: true };
		const [tree] = treesOf({
			section: relationship('parent', belongsTo('section', { foreign_key: 'parent_id', ...over })),
			question: (raw) => {
				raw.relationships.first_in = belongsTo('form_version', { foreign_key: 'first_in_id', ...over });
				raw.relationships.author = belongsTo('author');
				raw.relationships.topic = belongsTo('topic', { on_delete: 'restrict' });
				raw.roles = { follow_up: { target: 'question', cardinality: 'one', on_delete: 'cascade' } };
			},
		});
		const refs = Object.fromEntries(tree!.parts.map((p) => [p.entity, p.refs.map((r) => `${r.key} → ${r.of}`)]));
		expect(refs).toEqual({
			section: ['parent_id → section'],
			question: ['section_id → section', 'first_in_id → form_version', 'follow_up_question_id → question'],
			rule: [],
			range_rule: [],
		});
	});

	it("leaves out the owner, the owner's other parts and what a part refers to outside", () => {
		const trees = treesOf({ question: relationship('author', belongsTo('author')) });
		for (const outside of ['form', 'topic', 'author']) expect(versionTreeWith(outside, trees)).toBeNull();
		for (const inside of ['form_version', 'section', 'range_rule']) expect(versionTreeWith(inside, trees)?.version).toBe('form_version');
	});

	it('counts a role as the reference it is', () => {
		const [tree] = treesOf({
			question: (raw) => delete raw.relationships.section,
			section: (raw) => (raw.roles = { opener: { target: 'question', cardinality: 'one', on_delete: 'cascade' } }),
		});
		expect(tree!.parts.map((p) => p.entity).indexOf('question')).toBeLessThan(tree!.parts.map((p) => p.entity).indexOf('section'));
	});

	it('says which entities refer to each other in a circle', () => {
		const [tree] = treesOf({ section: relationship('first', belongsTo('question', { on_delete: 'cascade', nullable: true })) });
		// Not `rule`, which only waits for `question`.
		expect([...tree!.cycle!].sort()).toEqual(['question', 'section']);
	});

	it('counts a reference of the version itself to a row under it as a circle: the version is inserted first', () => {
		const [tree] = treesOf({ form_version: relationship('opener', belongsTo('question', { nullable: true })) });
		expect(tree!.cycle).toEqual(['form_version', 'question']);
	});
});

describe('rendering one entity renders what its tree makes stale', () => {
	it('a version, or a part, brings everything under it: whether a repository refuses is printed in it', () => {
		const counterparts = (name: string) => inheritanceCounterparts(set(), new Set([name]));
		expect(counterparts('form_version')).toEqual(expect.arrayContaining(['form', 'question', 'section', 'rule', 'range_rule']));
		expect(counterparts('question')).toEqual(expect.arrayContaining(['form_version', 'rule', 'range_rule']));
		expect(counterparts('author')).toEqual([]);
	});
});

describe('what is refused', () => {
	it('a clean set, and a set with no versions at all, is accepted', () => {
		expect(errors()).toEqual([]);
		expect(validateVersions(set({ form_version: relationship('form', { type: 'part_of', target: 'form', foreign_key: 'form_id', inverse: 'versions' }) }), { junctions: [] })).toEqual([]);
	});

	// [what is changed, the set, words every author needs from the message]
	const cases: Array<[string, () => string[], string[]]> = [
		[
			'two version_of onto one owner',
			() => errors({}, [entity('form_draft', 'form_drafts', { relationships: { form: { type: 'version_of', target: 'form', foreign_key: 'form_id', inverse: 'drafts' } } })]),
			["'form_version'", 'relationships.form', 'is not built', "'form' already has versions, 'form_draft'"],
		],
		...VERSION_COLUMNS.map((c): [string, () => string[], string[]] => [
			`a field called ${c.name}`,
			() => errors({ form_version: (raw) => (raw.fields[c.name] = { type: 'string' }) }),
			["'form_version'", `'${c.name}' comes with version_of: rename yours`],
		]),
		[
			'the owner calls something live_version',
			() => errors({ form: relationship('live_version', { type: 'has_one', target: 'topic', foreign_key: 'form_id' }) }),
			["'form'", "'live_version' is relationship 'live_version'", 'rename yours'],
		],
		['soft_delete on a version', () => errors({ form_version: (raw) => (raw.behaviors = ['soft_delete']) }), ["'form_version'", 'soft_delete is refused on a version', 'Delete a draft, retire the live one']],
		['user_tracking on a version', () => errors({ form_version: (raw) => (raw.behaviors = ['user_tracking']) }), ["'form_version'", 'refused on a version', "Put user_tracking on 'form'"]],
		['user_tracking under one', () => errors({ rule: (raw) => (raw.behaviors = ['user_tracking']) }), ["'rule'", "refused under the version 'form_version'"]],
		[
			'a version that is the base of a family',
			() => errors({ form_version: (raw) => { raw.discriminator = 'kind'; raw.fields.kind = { type: 'enum', choices: ['a'], required: true }; } }),
			["'form_version'", 'on the base of a family is not built', 'put the kinds on a part of the version'],
		],
		[
			'a version inside a version',
			() => errors({}, [entity('section_version', 'section_versions', { relationships: { section: { type: 'version_of', target: 'section', foreign_key: 'section_id', inverse: 'versions' } } })]),
			["'section_version'", 'is not built', "'section' already freezes with 'form_version'"],
		],
		[
			'a family child in a tree with an owner of its own',
			() => errors({ range_rule: relationship('question', { type: 'part_of', target: 'question', foreign_key: 'question_id', inverse: 'ranges' }) }),
			["'range_rule'", 'relationships.question', "a child of 'rule' has no owner of its own", "Put the 'part_of' on 'rule'"],
		],
		[
			'a part whose base is outside the tree',
			() =>
				errors({}, [
					entity('note', 'notes', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['hint'], required: true } } }),
					entity('hint', 'hints', { inherits: 'note', relationships: { question: { type: 'part_of', target: 'question', foreign_key: 'question_id', inverse: 'hints' } } }),
				]),
			["'hint'", 'relationships.question', "Put the 'part_of' on 'note'"],
		],
		['a synced entity under a version', () => errors({ question: (raw) => (raw.entity.pattern = 'Integrated') }), ["'question'", 'not built under the version', 'a sync would write past the freeze']],
		['custom fields under a version', () => errors({ question: (raw) => (raw.eav = true) }), ["'question'", 'custom fields (eav) are not built']],
		[
			'a link to a row under a version',
			() => errors({}, [], [{ name: 'question_author', between: ['question', 'author'] }]),
			["'question'", "junction 'question_author' is not built", "'part_of' 'question' and refers to 'author'"],
		],
		['a link to the version itself', () => errors({}, [], [{ name: 'author_form_version', between: ['author', 'form_version'] }]), ["'form_version'", "junction 'author_form_version' is not built"]],
		[
			'a unique a copied part would break',
			() => errors({ question: (raw) => (raw.fields.code.unique = true) }),
			["'question'", 'fields.code.unique (code)', 'the value would then be there twice', "Add 'form_version_id' to it"],
		],
		[
			'a partial one: the copy matches the predicate too',
			() => errors({ question: (raw) => (raw.unique_indexes = [{ fields: ['code'], where: "code <> ''", name: 'q_code' }]) }),
			["'question'", 'unique_indexes[0] (code)', 'the where: does not help'],
		],
		[
			'a unique a new draft of the version would break',
			() => errors({ form_version: (raw) => (raw.unique_indexes = [{ fields: ['form_id', 'intro'] }]) }),
			["'form_version'", 'unique_indexes[0] (form_id, intro)', "Add 'number' to it", 'frozen_at IS NOT NULL'],
		],
		[
			'a partial one that lets drafts in',
			() => errors({ form_version: (raw) => (raw.unique_indexes = [{ fields: ['intro'], where: "frozen_at IS NOT NULL OR intro <> ''", name: 'v_intro' }]) }),
			["'form_version'", 'unique_indexes[0] (intro)', "'frozen_at IS NOT NULL' to its where:"],
		],
		[
			"a part's natural key without its owner",
			() => errors({ question: (raw) => (raw.unique_indexes = [{ fields: ['section_id', 'code'], natural_key: true }]) }),
			["'question'", 'an upsert on this natural_key could find a row of another version', "Add 'form_version_id' to it"],
		],
		[
			'restrict (the default) between two parts of one version',
			() => errors({ question: relationship('section', belongsTo('section')) }),
			["'question'", 'relationships.section', "'on_delete: restrict' to 'section'", 'impossible to delete', "Write 'on_delete: cascade'"],
		],
		[
			'set_null between them',
			() => errors({ question: relationship('section', belongsTo('section', { on_delete: 'set_null', nullable: true })) }),
			["'question'", "'on_delete: set_null' to 'section' would change a frozen row"],
		],
		['a self-reference that restricts', () => errors({ section: relationship('parent', belongsTo('section', { foreign_key: 'parent_id', nullable: true })) }), ["'section'", 'relationships.parent', "Write 'on_delete: cascade'"]],
		['a part that refers to the owner itself', () => errors({ question: relationship('form', belongsTo('form')) }), ["'question'", "'on_delete: restrict' to 'form'", "Then deleting a 'form' takes the rows that refer to it out of old versions too"]],
		[
			"a field's own foreign key to a row of the version",
			() => errors({ question: (raw) => (raw.fields.other_id = { type: 'uuid', foreign_key: 'sections.id' }) }),
			["'question'", 'fields.other_id.foreign_key', "a field's key has no 'on_delete'"],
		],
		[
			"a reference to another part of the owner that doesn't say",
			() => errors({ question: relationship('topic', belongsTo('topic')) }),
			["'question'", "'topic' is under 'form' too", "'on_delete: cascade': the rows that refer to it go, out of old versions too", "'form' may be impossible to delete while a version refers to one"],
		],
		[
			"a cascade on a family child's own reference",
			() => errors({ range_rule: relationship('author', belongsTo('author', { on_delete: 'cascade' })) }),
			["'range_rule'", 'is not built here', "removes this row but not its base, 'rule'", "Use 'on_delete: restrict', or declare the reference on 'rule'"],
		],
		[
			'a family child that refers to a row of its version',
			() => errors({ range_rule: relationship('section', belongsTo('section', { on_delete: 'cascade' })) }),
			["'range_rule'", "Declare the reference on 'rule', with 'on_delete: cascade'"],
		],
		[
			"a cascade on a version's own reference",
			() => errors({ form_version: relationship('author', belongsTo('author', { on_delete: 'cascade' })) }),
			["'form_version'", 'relationships.author', "deleting a 'author' deletes every version that refers to it whole, the live one too", "Use 'on_delete: restrict', or declare the reference on a part of the version"],
		],
		[
			"a cascade on a version's reference to another part of its owner",
			() => errors({ form_version: relationship('topic', belongsTo('topic', { on_delete: 'cascade' })) }),
			["'form_version'", 'relationships.topic', "deleting a 'topic' deletes every version", "Use 'on_delete: restrict'"],
		],
		[
			"a version's reference to another part of its owner that doesn't say",
			() => errors({ form_version: relationship('topic', belongsTo('topic')) }),
			["'form_version'", "'topic' is under 'form' too", "'form' may be impossible to delete while a version refers to one", "Write 'on_delete: restrict' to say so"],
		],
		...(['restrict', 'cascade'] as const).flatMap((on_delete): Array<[string, () => string[], string[]]> => [
			[
				`a version that refers to a row under it (${on_delete})`,
				() => errors({ form_version: relationship('opener', belongsTo('question', { on_delete, nullable: true })) }),
				["'form_version'", 'relationships.opener', "'question' is under this version", 'could copy neither first', "a boolean field on 'question'"],
			],
			[
				`a version that refers to a version (${on_delete})`,
				() => errors({ form_version: relationship('based_on', belongsTo('form_version', { foreign_key: 'based_on_id', on_delete, nullable: true })) }),
				["'form_version'", "relationships.based_on is not built: it refers to another version of the same 'form'", 'would delete a frozen version whole', "'form' could be impossible to delete"],
			],
			[
				`a version that refers to an owner again (${on_delete})`,
				() => errors({ form_version: relationship('replaces', belongsTo('form', { foreign_key: 'replaces_id', on_delete, nullable: true })) }),
				["'form_version'", "relationships.replaces is not built: it refers to a 'form', which this version is under already", 'Keep what it says in a field without a key'],
			],
		]),
		[
			"a version's field with a key to a row under it",
			() => errors({ form_version: (raw) => (raw.fields.opener_id = { type: 'uuid', foreign_key: 'questions.id' }) }),
			["'form_version'", 'fields.opener_id.foreign_key', "'question' is under this version"],
		],
		[
			'a circle',
			() => errors({ section: relationship('first', belongsTo('question', { on_delete: 'cascade', nullable: true })) }),
			["'form_version'", "'section'", "'question'", 'refer to each other in a circle'],
		],
	];

	for (const [what, run, words] of cases) {
		it(what, () => {
			const messages = run();
			const found = messages.find((m) => words.every((w) => m.includes(w)));
			expect(found ?? messages.join('\n')).toContain(words[0]!);
			expect(found, `no one message says all of ${JSON.stringify(words)}; got:\n${messages.join('\n')}`).toBeDefined();
			// No rule codes in what a person reads.
			expect(messages.join('\n')).not.toMatch(/\b[A-Z]{1,8}-?\d+\b/);
		});
	}

	// The accepted neighbour of each refusal, so none of them is broader than it says.
	const accepted: Array<[string, Record<string, Change>]> = [
		['a unique that names the part’s key', { question: (raw) => (raw.unique_indexes = [{ fields: ['form_version_id', 'code'], natural_key: true }]) }],
		['a unique that names another key into the version', { question: (raw) => (raw.unique_indexes = [{ fields: ['section_id', 'code'] }]) }],
		['a unique on the version that names number', { form_version: (raw) => (raw.unique_indexes = [{ fields: ['form_id', 'intro', 'number'] }]) }],
		['one that leaves drafts out', { form_version: (raw) => (raw.unique_indexes = [{ fields: ['form_id', 'intro'], where: 'frozen_at IS NOT NULL', name: 'v_intro' }]) }],
		['restrict to a row outside', { question: relationship('author', belongsTo('author')) }],
		['one live version a value: a draft has no live_from either', { form_version: (raw) => (raw.unique_indexes = [{ fields: ['intro'], where: 'live_from IS NOT NULL AND live_until IS NULL', name: 'v_live_intro' }]) }],
		["a version's own reference to a row outside, by restrict or set_null", { form_version: (raw) => Object.assign(raw.relationships, { author: belongsTo('author'), editor: belongsTo('author', { foreign_key: 'editor_id', on_delete: 'set_null', nullable: true }), topic: belongsTo('topic', { on_delete: 'restrict' }) }) }],
		['cascade and set_null to one', { question: relationship('author', belongsTo('author', { on_delete: 'set_null', nullable: true })), section: relationship('author', belongsTo('author', { on_delete: 'cascade' })) }],
		['restrict to another part of the owner, when it is written', { question: relationship('topic', belongsTo('topic', { on_delete: 'restrict' })) }],
		['a family child that keeps an outside row', { range_rule: relationship('author', belongsTo('author')) }],
		['soft_delete on a part', { rule: (raw) => (raw.behaviors = ['soft_delete']) }],
		['a label and a number of a part’s own', { question: (raw) => Object.assign(raw.fields, { label: { type: 'string' }, number: { type: 'integer' } }) }],
	];
	for (const [what, changes] of accepted) it(`accepts ${what}`, () => expect(errors(changes)).toEqual([]));

	it('a version may refer to a version of something else: by restrict, as a price list names the tax table it was priced with', () => {
		const others = () => [
			entity('tax_table', 'tax_tables', { fields: { name: { type: 'string', required: true } } }),
			entity('tax_table_version', 'tax_table_versions', {
				relationships: { tax_table: { type: 'version_of', target: 'tax_table', foreign_key: 'tax_table_id', inverse: 'versions' } },
			}),
		];
		const priced = (over: RawYaml) => ({ form_version: relationship('priced_with', belongsTo('tax_table_version', over)) });
		expect(errors(priced({}), others())).toEqual([]);
		expect(errors(priced({ on_delete: 'restrict' }), others())).toEqual([]);
		expect(errors(priced({ on_delete: 'cascade' }), others()).join('\n')).toContain("deleting a 'tax_table_version' deletes every version that refers to it whole");
	});

	it('a reference to something under an owner further up says its on_delete, and the message names that owner', () => {
		const partOf = (target: string, inverse: string) => ({ [target]: { type: 'part_of', target, foreign_key: `${target}_id`, inverse } });
		const text = { fields: { name: { type: 'string', required: true } } };
		// A shop has a tax table, and a department that has the form: deleting the shop reaches both ends of the reference.
		const shop = () => [
			entity('shop', 'shops', text),
			entity('department', 'departments', { ...text, relationships: partOf('shop', 'departments') }),
			entity('tax_table', 'tax_tables', { ...text, relationships: partOf('shop', 'tax_tables') }),
			entity('tax_table_version', 'tax_table_versions', {
				relationships: { tax_table: { type: 'version_of', target: 'tax_table', foreign_key: 'tax_table_id', inverse: 'versions' } },
			}),
		];
		const form: Change = (raw) => (raw.relationships = partOf('department', 'forms'));
		const priced = (over: RawYaml) => relationship('priced_with', belongsTo('tax_table_version', over));

		for (const holder of ['form_version', 'question']) {
			const said = errors({ form, [holder]: priced({}) }, shop());
			expect(said).toHaveLength(1);
			expect(said[0]).toContain(`'${holder}': relationships.priced_with: 'tax_table_version' is under 'shop' too`);
			expect(said[0]).toContain("'shop' may be impossible to delete while a version refers to one");
			expect(errors({ form, [holder]: priced({ on_delete: 'restrict' }) }, shop())).toEqual([]);
		}
		// The nearest owner they share is the one named, and one they don't share asks nothing.
		expect(errors({ form, question: relationship('topic', belongsTo('topic')) }, shop()).join()).toContain("'topic' is under 'form' too");
		expect(errors({ form_version: priced({}) }, shop())).toEqual([]);
	});

	describe('an owner that is a kind of something', () => {
		const text = { fields: { name: { type: 'string', required: true } } };
		const partOf = (target: string, inverse: string) => ({ [target]: { type: 'part_of', target, foreign_key: `${target}_id`, inverse } });
		// A form is a kind of document, as a contract is; a document has attachments.
		const documents = (over: RawYaml = {}) => [
			entity('document', 'documents', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['form', 'contract'], required: true } }, ...over }),
			entity('contract', 'contracts', { ...text, inherits: 'document' }),
			entity('attachment', 'attachments', { ...text, relationships: partOf('document', 'attachments') }),
		];
		const form: Change = (raw) => (raw.inherits = 'document');
		const to = (target: string, over: RawYaml = {}) => relationship('about', belongsTo(target, over));

		it('is followed up through its base: what the base’s own owner owns too says its on_delete', () => {
			const extra = [
				...documents({ relationships: partOf('shop', 'documents') }),
				entity('shop', 'shops', text),
				entity('tax_table', 'tax_tables', { ...text, relationships: partOf('shop', 'tax_tables') }),
				entity('tax_table_version', 'tax_table_versions', {
					relationships: { tax_table: { type: 'version_of', target: 'tax_table', foreign_key: 'tax_table_id', inverse: 'versions' } },
				}),
			];
			expect(errors({ form, form_version: to('tax_table_version') }, extra).join('\n')).toContain("'tax_table_version' is under 'shop' too");
			expect(errors({ form, form_version: to('tax_table_version', { on_delete: 'restrict' }) }, extra)).toEqual([]);
		});

		it('goes in one delete with its base, so a part that refers to that must cascade, and a version can’t', () => {
			const said = errors({ form, question: to('document') }, documents()).join('\n');
			expect(said).toContain("'question': relationships.about: 'on_delete: restrict' to 'document' could make a draft, or its 'form', impossible to delete");
			expect(errors({ form, question: to('document', { on_delete: 'cascade' }) }, documents())).toEqual([]);
			expect(errors({ form, form_version: to('document') }, documents()).join('\n')).toContain("it refers to a 'document', which this version is under already");
		});

		it('goes with the base’s parts, and not with its other kinds', () => {
			expect(errors({ form, question: to('attachment') }, documents()).join('\n')).toContain("'attachment' is under 'document' too");
			expect(errors({ form, question: to('contract') }, documents())).toEqual([]);
		});
	});

	it('a family child is offered only what it can write: restrict, or the reference on its base', () => {
		const said = errors({ range_rule: relationship('topic', belongsTo('topic')) }).join('\n');
		expect(said).toContain("Write 'on_delete: restrict': 'form' may then be impossible to delete while a version refers to one. Or declare the reference on 'rule', where it can cascade.");
		expect(said).not.toContain("'on_delete: cascade'");
		expect(errors({ range_rule: relationship('topic', belongsTo('topic', { on_delete: 'restrict' })) })).toEqual([]);
		expect(errors({ rule: relationship('topic', belongsTo('topic', { on_delete: 'cascade' })) })).toEqual([]);
	});

	it('a nullable key into the version does not save a unique whose NULLs count as equal', () => {
		const nullable: Change = (raw) => {
			raw.relationships.section = belongsTo('section', { on_delete: 'cascade', nullable: true });
			raw.unique_indexes = [{ fields: ['section_id', 'code'], nulls_not_distinct: true }];
		};
		expect(errors({ question: nullable }).join('\n')).toContain('the value would then be there twice');
		expect(errors({ question: (raw) => { nullable(raw); raw.unique_indexes[0].nulls_not_distinct = false; } })).toEqual([]);
	});

	it('a unique across tenants, or over an expression, is asked the same: only a key into the version tells the copy apart', () => {
		const unique = (entry: RawYaml): Change => (raw) => {
			raw.tenant_scoped = true;
			raw.fields.tenant_id = { type: 'uuid', nullable: true };
			raw.unique_indexes = [entry];
		};
		const lower = { expression: 'lower(code)' };
		const said = 'the value would then be there twice';
		expect(errors({ question: unique({ fields: ['code'], tenant: false }) }).join('\n')).toContain(said);
		expect(errors({ question: unique({ fields: ['form_version_id', 'code'], tenant: false }) })).toEqual([]);
		expect(errors({ question: unique({ fields: [lower], name: 'q_code' }) }).join('\n')).toContain('(lower(code)): a new draft copies this row');
		expect(errors({ question: unique({ fields: ['form_version_id', lower], name: 'q_code' }) })).toEqual([]);
	});

	it('a tenant-scoped part follows the same rule: with an optional key in it, two empty values never collide', () => {
		// The rule is `uniqueFactsOf`'s, read and not restated: the tenant's own emptiness never makes another column's collide.
		const scoped = (unique: RawYaml): Change => (raw) => {
			raw.tenant_scoped = true;
			raw.fields.tenant_id = { type: 'uuid', nullable: true };
			raw.relationships.section = belongsTo('section', { on_delete: 'cascade', nullable: true });
			raw.unique_indexes = [{ fields: ['section_id', 'code'], ...unique }];
		};
		expect(errors({ question: scoped({}) })).toEqual([]);
		expect(errors({ question: scoped({ nulls_not_distinct: true }) }).join('\n')).toContain('the value would then be there twice');
	});
});
