/**
 * A link that isn't `tenant_scoped` onto a tenant's row (KEY-1, PART-3): one mistake, one refusal. And what a message says to
 * write is written, in its own words, and passes: an author who follows it isn't sent from one refusal to the next.
 */
import { describe, expect, it } from 'bun:test';

import type { AnalysisIssue } from '../../analyzer/types';
import { validateInheritance } from '../../parser/validate-inheritance';
import { validateLinks } from '../../parser/validate-links';
import { validateParts } from '../../parser/validate-parts';
import { validateReferences } from '../../parser/validate-references';
import { validateTenancy } from '../../parser/validate-tenancy';
import { validateVersions } from '../../parser/validate-versions';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { definitionsOf, parseRaw, type RawYaml } from './inheritance-family';

const TENANCY = { tenancyColumn: 'tenant_id', tablePrefix: '', tenantEntity: null };
const TENANT = { tenant_scoped: true } as const;

const entity = (name: string, more: Partial<RawYaml> = {}): RawYaml => ({ entity: { name, plural: `${name}s` }, fields: {}, ...more }) as RawYaml;
const to = (target: string, more: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...more });
const partOf = (target: string, inverse: string, type = 'part_of') => ({ type, target, foreign_key: `${target}_id`, inverse });
/** A link by the pair of its first two relationships. */
const link = (name: string, relationships: Record<string, any>, more: Partial<RawYaml> = {}): RawYaml =>
	entity(name, {
		relationships,
		unique_indexes: [{ fields: Object.values(relationships).slice(0, 2).map((r) => r.foreign_key), natural_key: true }],
		...more,
	} as Partial<RawYaml>);

/** Every rule that reads a tenant or a link, as `entity validate` and `entity new` run them. */
function issuesOf(set: RawYaml[]): AnalysisIssue[] {
	const entities = set.map((raw) => parseRaw(raw));
	return [
		...validateInheritance(entities, { ...TENANCY, syncMode: 'api' }),
		// The question to a table that is shared (`tenant_unsaid`) is a warning of its own, and not this file's.
		...validateTenancy(set.map((raw) => ({ definition: EntityDefinitionSchema.parse(raw) })), TENANCY).issues.filter((i) => i.type !== 'tenant_unsaid'),
		...validateParts(entities, { ...TENANCY, definitions: definitionsOf(set) }),
		...validateVersions(entities, { junctions: [], ...TENANCY }),
		...validateReferences(entities, TENANCY),
		...validateLinks(entities, TENANCY),
	];
}
const only = (set: RawYaml[]): string => {
	const issues = issuesOf(set);
	expect(issues.map((i) => i.message)).toHaveLength(1);
	expect(issues[0]!.severity).toBe('error');
	return issues[0]!.message;
};

const names = (text: string): string[] => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1]!);

/** Writes what the message says under "Write 'tenant_scoped: …' on …": the line it prints, on the entities it names. */
function scoped(set: RawYaml[], message: string): RawYaml[] {
	const [, line, on] = /rite '(tenant_scoped: [^']+)' on ((?:'\w+'(?:, | and )?)+)/.exec(message)!;
	const column = /column: (\w+)/.exec(line!)?.[1];
	const named = names(on!);
	expect(named.filter((name) => !set.some((raw) => raw.entity.name === name))).toEqual([]);
	return set.map((raw) => (named.includes(raw.entity.name) ? { ...raw, tenant_scoped: column ? { column } : true } : raw)) as RawYaml[];
}
/** Writes what it says under "write 'cross_tenant: true' on …", and the `on_delete:` that goes with it. */
function crossing(set: RawYaml[], entityName: string, message: string): RawYaml[] {
	const on = (line: string) => names(new RegExp(`'${line}' on (?:its relationships? )?((?:'\\w+'(?:, | and )?)+)`).exec(message)?.[1] ?? '');
	const [cross, restrict] = [on('cross_tenant: true'), on('on_delete: restrict')];
	expect(cross.length).toBeGreaterThan(0);
	return set.map((raw) =>
		raw.entity.name !== entityName
			? raw
			: {
					...raw,
					relationships: Object.fromEntries(
						Object.entries(raw.relationships as Record<string, object>).map(([name, rel]) => [
							name,
							{ ...rel, ...(cross.includes(name) ? { cross_tenant: true } : {}), ...(restrict.includes(name) ? { on_delete: 'restrict' } : {}) },
						]),
					),
				},
	) as RawYaml[];
}

const company = entity('company', TENANT);
const contact = entity('contact', TENANT);
const topic = entity('topic');
const SEES = 'every tenant that can list it sees which rows belong together';

describe('a link with no tenant, onto a tenant’s row', () => {
	it('that neither side owns: one refusal, naming both ends and both ways out', () => {
		expect(only([company, contact, link('employment', { contact: to('contact'), company: to('company') })])).toBe(
			`'employment' links 'contact' and 'company', whose rows are a tenant's, and its own rows are not: ${SEES}. ` +
				"Write 'tenant_scoped: true' on 'employment'. If every tenant is meant to see that, write 'cross_tenant: true' on its relationships 'contact' and 'company' instead.",
		);
	});

	const cases: Record<string, { set: RawYaml[]; link: string }> = {
		'neither side owns it': { set: [company, contact, link('employment', { contact: to('contact'), company: to('company') })], link: 'employment' },
		'one end is shared': { set: [company, topic, link('company_topic', { company: to('company'), topic: to('topic') })], link: 'company_topic' },
		'it goes with an end': {
			set: [company, contact, link('employment', { contact: to('contact', { on_delete: 'cascade' }), company: to('company') })],
			link: 'employment',
		},
		'it is linked to itself': {
			set: [
				contact,
				link('contact_link', {
					from_contact: { ...to('contact'), foreign_key: 'from_contact_id' },
					to_contact: { ...to('contact'), foreign_key: 'to_contact_id' },
				}),
			],
			link: 'contact_link',
		},
		'it names a third row of a tenant’s': {
			set: [company, contact, topic, link('contact_topic', { contact: to('contact'), topic: to('topic'), introducer: { ...to('company'), foreign_key: 'introducer_id' } })],
			link: 'contact_topic',
		},
		'its ends’ tenant is in a column of their own': {
			set: [entity('depot', { tenant_scoped: { column: 'operator_id' } }), topic, link('depot_topic', { depot: to('depot'), topic: to('topic') })],
			link: 'depot_topic',
		},
		'it is part of a shared owner': { set: [company, topic, link('topic_company', { topic: partOf('topic', 'companies'), company: to('company') })], link: 'topic_company' },
		'its owner has other parts, and an owner': {
			set: [
				company,
				entity('board'),
				entity('topic', { relationships: { board: partOf('board', 'topics') } }),
				entity('topic_note', { relationships: { topic: partOf('topic', 'notes') } }),
				link('topic_company', { topic: partOf('topic', 'companies'), company: to('company') }),
			],
			link: 'topic_company',
		},
		'it is under a version': {
			set: [
				company,
				entity('form'),
				entity('form_version', { relationships: { form: partOf('form', 'versions', 'version_of') } }),
				entity('question', { relationships: { form_version: partOf('form_version', 'questions') } }),
				link('question_company', { question: partOf('question', 'companies'), company: to('company') }),
			],
			link: 'question_company',
		},
		'its owner is a kind of a family': {
			set: [
				company,
				entity('file', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['scan'], required: true } } } as Partial<RawYaml>),
				entity('scan', { inherits: 'file' } as Partial<RawYaml>),
				link('scan_company', { scan: partOf('scan', 'companies'), company: to('company') }),
			],
			link: 'scan_company',
		},
	};
	for (const [what, { set, link: name }] of Object.entries(cases)) {
		it(`${what}: one refusal, and either thing it says to write passes`, () => {
			const message = only(set);
			expect(message).toStartWith(`'${name}' links `);
			expect(issuesOf(scoped(set, message))).toEqual([]);
			expect(issuesOf(crossing(set, name, message))).toEqual([]);
		});
	}

	it('names only the ends that say nothing: `cross_tenant: true` on one of them is that one’s answer', () => {
		const message = only([company, contact, link('employment', { contact: to('contact', { cross_tenant: true }), company: to('company') })]);
		expect(message).toContain("links 'company', whose");
		expect(message).toContain("on its relationship 'company' instead");
	});

	it('that is part of a tenant’s row: the part’s rule says it, once, with the line to write', () => {
		const set = [company, contact, link('company_contact', { company: partOf('company', 'contacts'), contact: to('contact') })];
		const message = only(set);
		expect(message).toEndWith("'company' is tenant_scoped on 'tenant_id', 'company_contact' is not tenant_scoped. Write 'tenant_scoped: true' on 'company_contact'.");
		expect(issuesOf(scoped(set, message))).toEqual([]);
	});

	it('an entity that is no link keeps the reference’s own words, and names what shares its tenant', () => {
		const plain = (relationships: object) => only([company, topic, entity('note', { relationships } as Partial<RawYaml>)]);
		expect(plain({ company: to('company') })).toContain("'note' relationship 'company': 'note' is not tenant_scoped and 'company' is");
		expect(plain({ topic: partOf('topic', 'notes'), company: to('company') })).toContain("make 'note' and 'topic' tenant_scoped, or");
	});
});
