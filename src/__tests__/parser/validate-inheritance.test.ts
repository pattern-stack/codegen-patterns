/**
 * RFC-0006 cross-entity rules (#875, slice S1) — `validateInheritance`.
 *
 * The fixture family (test/fixtures/inheritance/entities, RFC §13.1) is loaded
 * through the real loader and must validate clean. Every other case is that
 * family with ONE line changed, asserting the message names the entities and
 * fields involved. Rule numbers are the RFC's.
 */

import { describe, expect, it } from 'bun:test';

import { registerLibraryPattern, _unregisterLibraryPatternForTests } from '../../patterns/registry';
import { inheritanceCounterparts, validateInheritance } from '../../parser/validate-inheritance';
import { familyWith, loadFamily, parseRaw, type Mutations, type RawYaml } from './inheritance-family';

const OPTS = { tenancyColumn: 'tenant_id', syncMode: 'electric' } as const;
/** No entity of the family is the tenant itself. */
const outside = { tenancyColumn: 'tenant_id', tenantEntity: null };

function errorsFor(mutations: Mutations) {
	return validateInheritance(familyWith(mutations), OPTS).filter((i) => i.severity === 'error');
}

/**
 * The messages a case produces, joined (at least one error, not exactly one). One change can break more than one
 * rule (a lookup enum that stops being shared also fails the participant that
 * matches it), so a case asserts the message it is about is present — and that
 * the family stops being clean, which `errors.length > 0` states.
 */
function errorMessages(mutations: Mutations): string {
	const errors = errorsFor(mutations);
	expect(errors.length).toBeGreaterThan(0);
	return errors.map((e) => e.message).join('\n');
}

describe('a default on the kind column (ACCESS-2c-1)', () => {
	const kindDefault = (value: string) => ({
		communication: (raw: { fields: Record<string, Record<string, unknown>> }) => {
			raw.fields.kind!.default = value;
		},
	});

	it('is refused when it names a kind with a table: a create that names no kind would leave a row with no child', () => {
		expect(errorMessages(kindDefault('meeting') as Mutations)).toContain(
			"communication: kind has the default 'meeting', a kind with a table of its own (meeting). Leave the default out, or name a kind that has none.",
		);
	});

	it('is fine when it names one that has none', () => {
		expect(errorsFor(kindDefault('message') as Mutations)).toEqual([]);
	});
});

describe('a default that is not one of the choices (ENUM-1)', () => {
	const errors = (...fields: Record<string, Record<string, unknown>>[]) =>
		validateInheritance(
			[
				parseRaw({ entity: { name: 'invoice', plural: 'invoices' }, fields: fields[0]! }, 'invoice.yaml'),
				...fields.slice(1).map((f) => parseRaw({ entity: { name: 'payment', plural: 'payments' }, fields: f }, 'payment.yaml')),
			],
			OPTS,
		).map((i) => i.message);
	const status = (more: Record<string, unknown>) => ({ type: 'enum', choices: ['draft', 'sent'], ...more });

	it('is refused: a scalar, an element of an array, and one of a borrowed list', () => {
		expect(errors({ status: status({ default: 'drat' }) })).toEqual([
			"'invoice.status' default: 'drat' is not a choice of 'status'. Its choices are draft, sent.",
		]);
		expect(errors({ labels: { type: 'string_array', choices: ['red', 'blue'], default: ['red', 'piad'] } })).toEqual([
			"'invoice.labels' default: 'piad' is not a choice of 'labels'. Its choices are red, blue.",
		]);
		expect(errors({ status: status({}) }, { state: { type: 'enum', choices_of: 'invoice.status', default: 'paid' } })).toEqual([
			"'payment.state' default: 'paid' is not a choice of 'state'. Its choices are draft, sent.",
		]);
	});

	it('is fine when it is one, is empty, or is null', () => {
		expect(
			errors({
				status: status({ default: 'sent' }),
				other: status({ default: null, nullable: true }),
				labels: { type: 'string_array', choices: ['red'], default: [] },
				tags: { type: 'string_array', choices: ['red'], default: ['red'] },
				title: { type: 'string', default: 'anything' },
			}),
		).toEqual([]);
	});
});

describe('the fixture family', () => {
	it('validates clean through the real loader', () => {
		expect(validateInheritance(loadFamily(), OPTS)).toEqual([]);
	});

	it('contains both bases, their children (one fields-only) and the match-only entities', () => {
		const names = loadFamily().map((e) => e.name).sort();
		expect(names).toEqual([
			'communication',
			'communication_note',
			'communication_participant',
			'communication_participant_role',
			'communication_part',
			'email',
			'email_communication_part',
			'email_thread',
			'meeting',
			'message_communication_part',
			'meeting_transcript',
			'party',
			'transcript_communication_part',
		].sort());
	});
});

describe('R1 — discriminator and choices_of', () => {
	it('R1: a child whose base declares no discriminator', () => {
		const msg = errorMessages({ communication: (r) => delete r.discriminator });
		// meeting, email and the parts' base are unaffected; both children of communication fail.
		expect(msg).toContain('R1');
	});

	it('R1: a child of a base without discriminator names both entities', () => {
		const errors = errorsFor({ communication: (r) => delete r.discriminator });
		const messages = errors.map((e) => e.message).join('\n');
		expect(messages).toContain("'meeting' inherits 'communication'");
		expect(messages).toContain("'email' inherits 'communication'");
	});

	it('R1: choices_of naming an entity that does not exist', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => {
				r.fields.kind.choices_of = 'nowhere.kind';
			},
		});
		expect(msg).toContain("'communication_participant_role.kind'");
		expect(msg).toContain("there is no entity 'nowhere'");
	});

	it('R1: choices_of naming a field the owner does not declare', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => {
				r.fields.kind.choices_of = 'communication.missing';
			},
		});
		expect(msg).toContain("'communication' declares no field 'missing'");
	});

	it('R1: choices_of naming a field that is not an enum', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => {
				r.fields.kind.choices_of = 'communication.source';
			},
		});
		expect(msg).toContain("'communication.source' is 'type: string', not an enum");
	});

	it('R1: choices_of does not chain through another choices_of', () => {
		const errors = errorsFor({
			communication_participant_role: (r) => {
				r.fields.kind.choices_of = 'communication_part.kind';
			},
		});
		const msg = errors.map((e) => e.message).join('\n');
		expect(msg).toContain("'communication_part.kind' must declare literal 'choices:'");
		expect(msg).toContain('does not chain');
	});

	it('R1: choices_of may not name the entity itself', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => {
				r.fields.kind.choices_of = 'communication_participant_role.role';
			},
		});
		expect(msg).toContain("'communication_participant_role.kind'");
		expect(msg).toContain("entity's own field");
	});

	it('R1: a discriminator whose choices come from choices_of resolves to the referenced list', () => {
		// communication_part.kind is choices_of: communication.kind; the child's `as: meeting` is checked against it.
		expect(validateInheritance(loadFamily(), OPTS)).toEqual([]);
		const msg = errorMessages({
			transcript_communication_part: (r) => {
				r.inherits = { base: 'communication_part', as: 'voicemail' };
			},
		});
		expect(msg).toContain("no choice 'voicemail'");
		expect(msg).toContain('meeting, email, message');
	});
});

describe('R2 — one child per choice; `as:` is a choice', () => {
	it('R2: `as:` names a value the base does not list', () => {
		const msg = errorMessages({ meeting: (r) => (r.inherits = { base: 'communication', as: 'call' }) });
		expect(msg).toContain('R2');
		expect(msg).toContain("'meeting'");
		expect(msg).toContain("'communication.kind'");
		expect(msg).toContain("no choice 'call'");
	});

	it('R2: two children of one kind', () => {
		const msg = errorMessages({
			email: (r) => (r.inherits = { base: 'communication', as: 'meeting' }),
		});
		expect(msg).toContain('R2');
		expect(msg).toContain("'email'");
		expect(msg).toContain("'meeting'");
		expect(msg).toContain("both the 'meeting' kind of 'communication'");
	});

	it('R2: a base-only kind is fine: a choice with no child', () => {
		// Drop the only child of the 'email' kind; the choice stays on the base.
		expect(errorsFor({ email: (r) => (r.inherits = undefined) }).filter((e) => e.message.includes('R2'))).toEqual([]);
	});
});

describe('R3 — one level', () => {
	it('R3: a child cannot be a base', () => {
		const msg = errorMessages({
			meeting_transcript: (r) => {
				r.inherits = 'meeting';
				delete r.tenant_scoped; // a child's is its base's (R5)
			},
		});
		expect(msg).toContain('R3');
		expect(msg).toContain("'meeting_transcript' inherits 'meeting'");
		expect(msg).toContain("which itself inherits 'communication'");
	});

	it('R3: inheriting an entity that does not exist names it', () => {
		const msg = errorMessages({ meeting: (r) => (r.inherits = 'conversation') });
		expect(msg).toContain("'meeting' inherits 'conversation'");
		expect(msg).toContain('no entity');
	});

	it('R3: an entity cannot inherit itself', () => {
		expect(errorMessages({ meeting: (r) => (r.inherits = 'meeting') })).toContain("'meeting' inherits itself");
	});
});

describe('R4 — no name on both tables', () => {
	it('R4: a child field that the base declares', () => {
		const msg = errorMessages({ meeting: (r) => (r.fields.source = { type: 'string', nullable: true }) });
		expect(msg).toContain('R4');
		expect(msg).toContain("'meeting' declares field 'source'");
		expect(msg).toContain("base 'communication'");
	});

	it('R4: a child FK column that the base declares', () => {
		const msg = errorMessages({
			communication: (r) => {
				r.fields.thread_id = { type: 'uuid', nullable: true };
			},
		});
		expect(msg).toContain("'email' declares foreign key 'thread_id'");
		expect(msg).toContain("'communication' declares field 'thread_id'");
	});

	it('R4: a child relation key that the base declares', () => {
		const msg = errorMessages({
			communication: (r) => {
				r.relationships = { transcripts: { type: 'has_many', target: 'meeting_transcript', foreign_key: 'meeting_id' } };
			},
		});
		expect(msg).toContain("'meeting' declares relationship 'transcripts'");
		expect(msg).toContain("'communication' declares relationship 'transcripts'");
	});

	it('R4: a child that redeclares the base discriminator or a behavior column', () => {
		const discriminator = errorMessages({ meeting: (r) => (r.fields.kind = { type: 'string', nullable: true }) });
		expect(discriminator).toContain("'meeting' declares field 'kind'");
		const behavior = errorMessages({ meeting: (r) => (r.fields.created_at = { type: 'datetime', nullable: true }) });
		expect(behavior).toContain("'meeting' declares field 'created_at'");
		expect(behavior).toContain("'timestamps' behavior");
	});

	it("R4: a child's name that becomes the key of the base's", () => {
		const msg = errorMessages({ meeting: (r) => (r.fields.createdAt = { type: 'datetime', nullable: true }) });
		expect(msg).toContain("'meeting' declares field 'createdAt'");
		expect(msg).toContain("'timestamps' behavior");
	});

	it('R4: the reverse — a base declaring what a child declares', () => {
		const msg = errorMessages({ communication: (r) => (r.fields.title = { type: 'string', nullable: true }) });
		expect(msg).toContain("'meeting' declares field 'title'");
		expect(msg).toContain("'communication' declares field 'title'");
	});

	it("R4: a child field named after the relation the generator adds to its base", () => {
		const msg = errorMessages({ meeting: (r) => (r.fields.communication = { type: 'string', nullable: true }) });
		expect(msg).toContain("'meeting' declares field 'communication'");
		expect(msg).toContain("relation to its base 'communication'");
	});

	it("R4: a base field named after the relation the generator adds to a child", () => {
		const msg = errorMessages({ communication: (r) => (r.fields.meeting = { type: 'string', nullable: true }) });
		expect(msg).toContain("'communication' declares field 'meeting'");
		expect(msg).toContain("relation to its child 'meeting'");
	});
});

describe('R4 — match-derived and role-derived columns', () => {
	it('R4: a child deriving a column via match: that the base declares', () => {
		const msg = errorMessages({
			communication: (r) => (r.fields.thread_topic = { type: 'string', nullable: true }),
			email_thread: (r) => {
				r.fields.topic = { type: 'string', required: true };
			},
			email: (r) => {
				r.relationships.thread.match = { thread_topic: 'topic' };
			},
		});
		expect(msg).toContain("'email' relationship 'thread': match on a base's column is not built: 'thread_topic' is on the base 'communication'");
	});

	it('R4: a child role whose derived FK column the base declares', () => {
		const msg = errorMessages({
			communication: (r) => (r.fields.attendee_party_id = { type: 'uuid', nullable: true }),
			meeting: (r) => (r.roles = { attendee: { target: 'party', cardinality: 'one' } }),
		});
		expect(msg).toContain("'meeting' declares foreign key 'attendee_party_id' (role 'attendee')");
		expect(msg).toContain("'communication' declares field 'attendee_party_id'");
	});
});

describe('R6 — a child declares a pattern only over its own columns', () => {
	it('R6: pattern config naming a base column', () => {
		const msg = errorMessages({
			meeting: (r) => {
				r.entity.patterns = ['Activity'];
				r.entity.config = { Activity: { occurredAt: 'created_at' } };
			},
		});
		expect(msg).toContain('R6');
		expect(msg).toContain("'meeting' declares pattern 'Activity', which reads the column 'created_at'");
		expect(msg).toContain("'communication'");
	});

	it('R6: Activity on a child reads occurred_at, which the base owns', () => {
		const msg = errorMessages({ meeting: (r) => (r.entity.patterns = ['Activity']) });
		expect(msg).toContain("'meeting' declares pattern 'Activity', which reads the column 'occurred_at'");
		expect(msg).toContain("'communication'");
	});

	it('R6: Activity reads its derived subject column (subject: owner -> owner_id), which the base owns', () => {
		const msg = errorMessages({
			communication: (r) => {
				r.relationships = { owner: { type: 'belongs_to', target: 'party', foreign_key: 'owner_id' } };
			},
			meeting: (r) => {
				r.entity.patterns = ['Activity'];
				r.entity.config = { Activity: { subject: 'owner', occurredAt: 'starts_at' } };
			},
		});
		expect(msg).toContain("'meeting' declares pattern 'Activity', which reads the column 'owner_id'");
		expect(msg).toContain("base 'communication'");
	});

	it('R6: an explicit subjectColumn the base owns', () => {
		const msg = errorMessages({
			communication: (r) => {
				r.relationships = { owner: { type: 'belongs_to', target: 'party', foreign_key: 'owner_id' } };
			},
			meeting: (r) => {
				r.entity.patterns = ['Activity'];
				r.entity.config = { Activity: { subjectColumn: 'owner_id', occurredAt: 'starts_at' } };
			},
		});
		expect(msg).toContain("reads the column 'owner_id'");
	});

	it('R6: a string in config that merely equals a base column name is not a column read', () => {
		// Only the pattern says which columns it reads; an unrelated config string is not compared.
		expect(
			errorsFor({
				meeting: (r) => {
					r.entity.patterns = ['Activity'];
					r.entity.config = { Activity: { occurredAt: 'starts_at', subject: 'source' } };
				},
			}),
		).toEqual([]);
	});

	it('R6: Activity reads user_id (findByUserId), which the base owns', () => {
		const msg = errorMessages({
			communication: (r) => (r.fields.user_id = { type: 'uuid', required: true }),
			meeting: (r) => {
				r.entity.patterns = ['Activity'];
				r.entity.config = { Activity: { occurredAt: 'starts_at' } };
			},
		});
		expect(msg).toContain("'meeting' declares pattern 'Activity', which reads the column 'user_id'");
	});

	it('R6: Metadata reads entity_id and entity_type, which the base owns', () => {
		const msg = errorMessages({
			communication: (r) => {
				r.fields.entity_id = { type: 'uuid', required: true };
				r.fields.entity_type = { type: 'string', required: true };
			},
			meeting: (r) => {
				delete r.entity.patterns;
				r.entity.pattern = 'Metadata';
			},
		});
		expect(msg).toContain("'meeting' declares pattern 'Metadata', which reads the column 'entity_id'");
		expect(msg).toContain("which reads the column 'entity_type'");
	});

	it('R6 fails closed: a domain pattern with no columnsRead on a child names the pattern', () => {
		const msg = errorMessages({
			meeting: (r) => {
				delete r.entity.patterns;
				r.entity.pattern = 'Knowledge';
			},
		});
		expect(msg).toContain("R6 — 'meeting' declares pattern 'Knowledge', which does not state the columns it reads");
	});

	it('R6 fails closed: a capability with no columnsRead names the capability', () => {
		registerLibraryPattern({ name: 'ProbeCap', kind: 'capability', mixin: 'WithProbe', mixinImport: '@x/probe' });
		try {
			const msg = errorMessages({ meeting: (r) => (r.entity.patterns = ['ProbeCap']) });
			expect(msg).toContain("R6 — 'meeting' declares pattern 'ProbeCap', which does not state the columns it reads");
		} finally {
			_unregisterLibraryPatternForTests('ProbeCap');
		}
	});

	it('R6: a capability that states columnsRead is checked against the base, and [] passes', () => {
		registerLibraryPattern({
			name: 'ProbeReads',
			kind: 'capability',
			mixin: 'WithProbe',
			mixinImport: '@x/probe',
			columnsRead: () => ['source'],
		});
		registerLibraryPattern({
			name: 'ProbeNone',
			kind: 'capability',
			mixin: 'WithNone',
			mixinImport: '@x/none',
			columnsRead: () => [],
		});
		try {
			const msg = errorMessages({ meeting: (r) => (r.entity.patterns = ['ProbeReads']) });
			expect(msg).toContain("'meeting' declares pattern 'ProbeReads', which reads the column 'source'");
			expect(errorsFor({ meeting: (r) => (r.entity.patterns = ['ProbeNone']) })).toEqual([]);
		} finally {
			_unregisterLibraryPatternForTests('ProbeReads');
			_unregisterLibraryPatternForTests('ProbeNone');
		}
	});

	it('R6: Base on a child is not an error', () => {
		expect(errorsFor({ meeting: (r) => (r.entity.patterns = ['Base']) })).toEqual([]);
	});

	it('R6: Activity on a child over its own column is fine', () => {
		const errors = errorsFor({
			meeting: (r) => {
				r.entity.patterns = ['Activity'];
				r.entity.config = { Activity: { occurredAt: 'starts_at' } };
			},
		});
		expect(errors).toEqual([]);
	});
});

describe('R4 — pattern-contributed columns', () => {
	it('R4: a pattern on the base contributes a column the child also declares', () => {
		registerLibraryPattern({ name: 'ProbeNamed', extends: ['Base'], columns: [{ name: 'display_name', type: 'text' }] });
		try {
			const msg = errorMessages({
				communication: (r) => (r.entity.patterns = ['ProbeNamed']),
				meeting: (r) => (r.fields.display_name = { type: 'string' }),
			});
			expect(msg).toContain('R4');
			expect(msg).toContain("the 'display_name' column of the 'ProbeNamed' pattern");
		} finally {
			_unregisterLibraryPatternForTests('ProbeNamed');
		}
	});
});

describe('R7 — a child query names only its own columns', () => {
	it('R7: a finder by a base column', () => {
		const msg = errorMessages({ meeting: (r) => (r.queries = [{ by: ['source'] }]) });
		expect(msg).toContain('R7');
		expect(msg).toContain("query on 'meeting' names 'source'");
		expect(msg).toContain("base 'communication'");
	});

	it('R7: an order by a base column', () => {
		const msg = errorMessages({ meeting: (r) => (r.queries = [{ by: ['title'], order: 'occurred_at desc' }]) });
		expect(msg).toContain("'occurred_at'");
	});

	it('R7: a search query filtering a base column', () => {
		const msg = errorMessages({ meeting: (r) => (r.queries = [{ name: 'search', filters: ['title', 'source'] }]) });
		expect(msg).toContain("R7 — a query on 'meeting' names 'source', a column of its base 'communication'");
	});

	it('R7: a search query whose free-text column is a base column', () => {
		const msg = errorMessages({
			meeting: (r) => (r.queries = [{ name: 'search', filters: ['title'], search: 'external_id' }]),
		});
		expect(msg).toContain("names 'external_id'");
	});

	it('R7: a search query over its own columns is fine', () => {
		expect(errorsFor({ meeting: (r) => (r.queries = [{ name: 'search', filters: ['title'], search: 'link' }]) })).toEqual([]);
	});

	it('R7: a finder by its own column is fine', () => {
		expect(errorsFor({ meeting: (r) => (r.queries = [{ by: ['title'] }]) })).toEqual([]);
	});
});

describe('R8 — one RESOLVED sync mode per family', () => {
	const run = (mutations: Mutations, syncMode: 'api' | 'electric' = OPTS.syncMode) =>
		validateInheritance(familyWith(mutations), { ...OPTS, syncMode }).filter((i) => i.severity === 'error');

	it('R8: a child that differs from its base', () => {
		const messages = run({
			communication: (r) => (r.entity.sync = 'electric'),
			meeting: (r) => (r.entity.sync = 'api'),
			email: (r) => (r.entity.sync = 'electric'),
		}).map((e) => e.message);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain('R8');
		expect(messages[0]).toContain("'meeting' syncs 'api' and its base 'communication' syncs 'electric'");
	});

	it('R8: a base declaring a mode the project default does not match, children undeclared', () => {
		const messages = run({ communication: (r) => (r.entity.sync = 'api') }, 'electric').map((e) => e.message);
		expect(messages).toHaveLength(2); // meeting and email
		expect(messages[0]).toContain("syncs 'electric' and its base 'communication' syncs 'api'");
		expect(messages[0]).toContain("in this project an entity with no 'sync:' syncs 'electric'");
	});

	it('R8: a base declaring the SAME mode the project resolves to, children undeclared, is fine', () => {
		expect(run({ communication: (r) => (r.entity.sync = 'electric') }, 'electric')).toEqual([]);
		expect(run({ communication: (r) => (r.entity.sync = 'api') }, 'api')).toEqual([]);
	});

	it('R8: the project default is the resolution, not the literal', () => {
		const messages = run({ communication: (r) => (r.entity.sync = 'electric') }, 'api').map((e) => e.message);
		expect(messages).toHaveLength(2);
		expect(messages[0]).toContain("syncs 'api' and its base 'communication' syncs 'electric'");
	});

	it('R8: the same mode on every member is fine', () => {
		const all = (r: { entity: { sync?: string } }) => (r.entity.sync = 'electric');
		expect(run({ communication: all, meeting: all, email: all })).toEqual([]);
	});
});

describe("R10 — a tenant_scoped base's tenant column is NOT NULL", () => {
	it('R10: a base that lets tenant_scoped emit the column is fine: it is NOT NULL (#868)', () => {
		expect(errorsFor({ communication: (r) => delete r.fields.tenant_id })).toEqual([]);
	});

	it('R10: a base with rows that belong to no tenant', () => {
		const msg = errorMessages({
			communication: (r) => {
				delete r.fields.tenant_id;
				r.tenant_scoped = { nullable: true };
			},
		});
		expect(msg).toContain("the tenant column 'tenant_id' of 'communication' can be NULL");
		expect(msg).toContain("remove 'nullable: true' from tenant_scoped");
	});

	it('R10: the tenant column is declared nullable', () => {
		const msg = errorMessages({ communication: (r) => (r.fields.tenant_id = { type: 'uuid', nullable: true }) });
		expect(msg).toContain("the tenant column 'tenant_id' of 'communication' can be NULL");
		expect(msg).toContain("remove 'nullable: true' from the field 'tenant_id'");
	});

	it('R10: the tenant column is adopted from a nullable belongs_to', () => {
		const msg = errorMessages({
			communication: (r) => {
				delete r.fields.tenant_id;
				r.relationships = { tenant: { type: 'belongs_to', target: 'party', foreign_key: 'tenant_id', nullable: true } };
			},
		});
		expect(msg).toContain("remove 'nullable: true' from the relationship 'tenant'");
	});

	it('R10: a NOT NULL belongs_to is accepted', () => {
		expect(
			errorsFor({
				communication: (r) => {
					delete r.fields.tenant_id;
					r.relationships = { tenant: { type: 'belongs_to', target: 'party', foreign_key: 'tenant_id' } };
				},
			}),
		).toEqual([]);
	});

	it('R10: a base that is not tenant_scoped is not checked', () => {
		expect(
			errorsFor({
				communication: (r) => {
					delete r.tenant_scoped;
					delete r.fields.tenant_id;
				},
			}),
		).toEqual([]);
	});
});

/** A reference with a `match:` onto the participant roles, whose `kind` is the communication's enum and `role` a string. */
const roleRef = (match: unknown, more: object = {}) => ({
	type: 'belongs_to',
	target: 'communication_participant_role',
	foreign_key: 'role_id',
	match,
	...more,
});

describe('match: the target column', () => {
	it('one the target does not have is refused, in either spelling', () => {
		for (const match of [{ kind: 'category' }, ['category']]) {
			expect(errorMessages({ communication_part: (r) => (r.relationships.communication.match = match) })).toContain(
				"'communication_part' relationship 'communication': match: 'communication' has no column 'category'. The right side of a match is a field or a foreign key of 'communication'.",
			);
		}
		expect(errorsFor({ communication_part: (r) => (r.relationships.communication.match = ['kind']) })).toEqual([]);
	});

	it('a nullable one is refused when the local column is derived from it', () => {
		const msg = errorMessages({ communication_participant_role: (r) => (r.fields.kind.required = false) });
		expect(msg).toContain(
			"'communication_participant' relationship 'role': match: 'communication_participant' has no column 'communication_kind', so it would be derived from " +
				"'communication_participant_role.kind', which can be NULL, and a key with a NULL in it is not checked. Declare 'communication_kind' under fields: and send it with the row.",
		);
	});

	it('... and is fine when the row has the column itself', () => {
		expect(
			errorsFor({
				communication_participant_role: (r) => (r.fields.kind.required = false),
				communication_part: (r) => (r.relationships.role = roleRef(['kind'])),
				// The others that derive from it are not this test's subject.
				communication_participant: (r) => delete r.relationships.role,
				communication_note: (r) => delete r.relationships.role,
			}),
		).toEqual([]);
	});
});

describe('match: a shape no foreign key can have', () => {
	it('two columns matched to one of the target`s', () => {
		const errors = errorsFor({ communication_part: (r) => (r.relationships.communication.match = { kind: 'kind', other_kind: 'kind' }) });
		expect(errors.map((e) => e.message)).toEqual([
			"'communication_part' relationship 'communication': match: 'kind' and 'other_kind' are both matched to 'communication.kind'. A key names each column of its target once: remove one of them.",
		]);
	});

	it('the reference matched to anything: it is the id already', () => {
		const errors = errorsFor({ communication_part: (r) => (r.relationships.communication.match = { kind: 'kind', communication_id: 'tenant_id' }) });
		expect(errors.map((e) => e.message)).toEqual([
			"'communication_part' relationship 'communication': match: 'communication_id' is the reference itself, which already names the communication by its id: remove it from 'match'.",
		]);
	});
});

describe("match: a copy of the target's tenant, on a reference that may cross", () => {
	const copy = (tenant_scoped: unknown, fields: object = {}) =>
		validateInheritance(
			[
				{ entity: { name: 'order', plural: 'orders' }, tenant_scoped, fields: { title: { type: 'string', required: true }, ...fields } },
				{
					entity: { name: 'note', plural: 'notes' },
					tenant_scoped: true,
					fields: { title: { type: 'string', required: true } },
					relationships: {
						order: { type: 'belongs_to', target: 'order', foreign_key: 'order_id', cross_tenant: true, match: { order_tenant_id: 'tenant_id' } },
					},
				},
			].map((raw) => parseRaw(raw)),
			OPTS,
		).map((i) => i.message);
	const nullable =
		"'note' relationship 'order': match: 'note' has no column 'order_tenant_id', so it would be derived from 'order.tenant_id', which can be NULL, and a key with a NULL in it is not checked. " +
		"Declare 'order_tenant_id' under fields: and send it with the row.";

	it('needs the target to declare the column, and prints it', () => {
		expect(copy(true)).toEqual([
			"'note' relationship 'order': match: 'order_tenant_id' would be derived from 'order.tenant_id', the tenant column that tenant_scoped makes, which 'order' doesn't declare. " +
				"Declare it under fields: of 'order': 'tenant_id: { type: uuid, required: true }'.",
		]);
		expect(copy(true, { tenant_id: { type: 'uuid', required: true } })).toEqual([]);
	});

	it('is refused as any copy of a column that can be NULL, declared or not', () => {
		expect(copy({ nullable: true })).toEqual([nullable]);
		expect(copy(true, { tenant_id: { type: 'uuid', nullable: true } })).toEqual([nullable]);
	});
});

describe('match: a local column the row has is held to the target`s', () => {
	it('the user column that user_tracking adds, on either side; it is a uuid unless it is declared as something else', () => {
		const matched = (note: object = {}, order: object = {}) =>
			validateInheritance(
				[
					{ entity: { name: 'order', plural: 'orders' }, tenant_scoped: true, behaviors: ['user_tracking'], fields: { title: { type: 'string', required: true } }, ...order },
					{
						entity: { name: 'note', plural: 'notes' }, tenant_scoped: true, behaviors: ['user_tracking'], fields: { title: { type: 'string', required: true } },
						relationships: { order: { type: 'belongs_to', target: 'order', foreign_key: 'order_id', match: ['user_id'] } }, ...note,
					},
				].map((raw) => parseRaw(raw)),
				OPTS,
			).map((i) => i.message);
		expect(matched()).toEqual([]);
		expect(matched({ fields: { user_id: { type: 'uuid', required: true } } })).toEqual([]);
		expect(matched({ fields: { user_id: { type: 'string', required: true } } })).toEqual([
			"'note' relationship 'order': match: 'note.user_id' is type string and 'order.user_id' is type uuid. The two columns of a key have one type.",
		]);
		expect(matched({}, { behaviors: [] })).toEqual([
			"'note' relationship 'order': match: 'order' has no column 'user_id'. The right side of a match is a field or a foreign key of 'order'.",
		]);
	});

	it('a field, another relationship`s key, a role`s key, the discriminator, the tenant column', () => {
		expect(
			errorsFor({
				communication_part: (r) => {
					r.fields.revision = { type: 'enum', choices_of: 'communication.kind', required: true };
					r.relationships.role = roleRef({ revision: 'kind' });
				},
				communication: (r) => (r.relationships = { role: roleRef({ kind: 'kind' }) }),
				party: (r) => (r.fields.home_id = { type: 'uuid', required: true }),
				communication_participant: (r) => {
					r.roles = { attendee: { target: 'party', cardinality: 'one' } };
					r.relationships.house = { type: 'belongs_to', target: 'party', foreign_key: 'house_id', match: { party_id: 'home_id' } };
					r.relationships.flat = { type: 'belongs_to', target: 'party', foreign_key: 'flat_id', match: { attendee_party_id: 'home_id' } };
					r.relationships.shed = { type: 'belongs_to', target: 'party', foreign_key: 'shed_id', match: { tenant_id: 'home_id' } };
				},
			}),
		).toEqual([]);
	});

	it('refused when the two columns have different types, each named as an author reads it', () => {
		expect(errorMessages({ communication_participant: (r) => (r.fields.communication_kind = { type: 'string', required: true }) })).toContain(
			"'communication_participant' relationship 'communication': match: 'communication_participant.communication_kind' is type string and 'communication.kind' is the enum of " +
				"'communication.kind'. The two columns of a key have one type.",
		);
		const role = errorMessages({ communication_part: (r) => (r.relationships.role = roleRef({ kind: 'role' })) });
		expect(role).toContain("'communication_part.kind' is the enum of 'communication.kind' and 'communication_participant_role.role' is type string");
		expect(role).not.toContain('choices_of:');
	});

	it('two enums with the same words are two Postgres types: say choices_of', () => {
		const msg = errorMessages({
			communication_part: (r) => (r.fields.kind = { type: 'enum', choices: ['meeting', 'email', 'message'], required: true }),
		});
		expect(msg).toContain("The two columns of a key have one type: declare 'kind' as 'choices_of: communication.kind'.");
	});

	it('a column a behavior writes is refused', () => {
		expect(
			errorMessages({
				communication_participant: (r) => {
					r.behaviors = ['timestamps'];
					r.relationships.communication.match = { created_at: 'kind' };
				},
			}),
		).toContain("match: 'created_at' is the 'created_at' column of the 'timestamps' behavior, which nobody writes to match a communication.");
	});
});

describe("match: a column on a family child's base", () => {
	const origin = (match: object) => ({ type: 'belongs_to', target: 'communication', foreign_key: 'origin_id', match });
	it('is not built, and says so once', () => {
		const errors = errorsFor({ transcript_communication_part: (r) => (r.relationships.origin = origin({ kind: 'kind' })) });
		expect(errors.map((e) => e.message)).toEqual([
			"'transcript_communication_part' relationship 'origin': match on a base's column is not built: 'kind' is on the base 'communication_part', and the key would need it on " +
				"'transcript_communication_part' too. Put the relationship on 'communication_part', or check it where the row is written.",
		]);
	});

	it('except its tenant column, which the child carries', () => {
		const party = { type: 'belongs_to', target: 'party', foreign_key: 'host_id', match: { tenant_id: 'home_id' } };
		expect(
			errorsFor({ party: (r) => (r.fields.home_id = { type: 'uuid', required: true }), meeting: (r) => (r.relationships.host = party) }),
		).toEqual([]);
	});
});

describe('match: two relationships that derive one column', () => {
	it('is clean when the types agree (the family itself)', () => {
		expect(validateInheritance(loadFamily(), OPTS)).toEqual([]);
	});

	it('refused when they differ', () => {
		expect(errorMessages({ communication_participant: (r) => (r.relationships.role.match = { communication_kind: 'role' }) })).toContain(
			"'communication_participant' relationship 'role': match: 'communication_kind' would be derived from two columns of different types, 'communication.kind' " +
				"(relationship 'communication', the enum of 'communication.kind') and 'communication_participant_role.role' (type string). Give them different local columns.",
		);
	});

	it('two enums with the same words are two lists', () => {
		expect(
			errorMessages({
				communication_participant_role: (r) => (r.fields.kind = { type: 'enum', choices: ['meeting', 'email', 'message'], required: true }),
			}),
		).toContain("Both columns must take the same list: declare one of them as 'choices_of:' the other.");
	});
});

describe('inheritanceCounterparts — what a render must also re-render', () => {
	const entities = () => loadFamily();
	// SHAPES-1: an entity's referrers come too (their shapes print its `api:` and scope); each case lists them apart.
	it('a child brings its base; a match: referrer brings its targets', () => {
		// meeting_transcript refers to meeting; communication_part and the role borrow the base's kinds (ENUM-1).
		expect(inheritanceCounterparts(entities(), new Set(['meeting']), outside).sort()).toEqual([
			'communication',
			'communication_part',
			'communication_participant_role',
			'meeting_transcript',
		]);
		// transcript_communication_part refers to communication_participant.
		expect(inheritanceCounterparts(entities(), new Set(['communication_participant']), outside).sort()).toEqual([
			'communication',
			'communication_participant_role',
			'transcript_communication_part',
		]);
	});
	it("a key that cascades brings its target, whose delete walks what hangs under it (FAM-1), and so does one held to the tenant (KEY-1)", () => {
		// transcript → meeting_transcript cascades; participant → communication_participant is `restrict`, and held.
		expect(inheritanceCounterparts(entities(), new Set(['transcript_communication_part']), outside).sort()).toEqual([
			'communication_part',
			'communication_participant',
			'meeting_transcript',
		]);
	});
	it("a base brings its children (FAM-2) and its referrers; a plain entity brings its referrers; nothing already rendered repeats", () => {
		// email and meeting read its scope; meeting_transcript refers to meeting, email_communication_part to email.
		expect(inheritanceCounterparts(entities(), new Set(['communication']), outside).sort()).toEqual([
			'communication_note',
			'communication_part',
			'communication_participant',
			'communication_participant_role',
			'email',
			'email_communication_part',
			'meeting',
			'meeting_transcript',
		]);
		expect(inheritanceCounterparts(entities(), new Set(['email_thread']), outside)).toEqual(['email']);
		expect(inheritanceCounterparts(entities(), new Set(['meeting', 'communication']), outside).sort()).toEqual([
			'communication_note',
			'communication_part',
			'communication_participant',
			'communication_participant_role',
			'email',
			'email_communication_part',
			'meeting_transcript',
		]);
	});
});

describe('inheritanceCounterparts — what borrows the rendered entity\'s list (choices_of:)', () => {
	const enumOf = (name: string, field: Record<string, unknown>, more: RawYaml = {}): RawYaml => ({
		entity: { name, plural: `${name}s` },
		fields: { kind: { type: 'enum', required: true, ...field } },
		...more,
	});
	const entities = [
		enumOf('item', { choices: ['clip', 'photo'] }, { discriminator: 'kind' }),
		{ entity: { name: 'clip', plural: 'clips' }, inherits: 'item', fields: {} },
		enumOf('label', { choices_of: 'item.kind' }),
		enumOf('invoice', { choices: ['draft'] }),
		enumOf('payment', { choices_of: 'invoice.kind' }),
	].map((r, i) => parseRaw(r as RawYaml, `b${i}.yaml`));
	const with_ = (name: string) => inheritanceCounterparts(entities, new Set([name]), 'tenant_id').sort();

	it('an owner brings its borrower', () => {
		expect(with_('invoice')).toEqual(['payment']);
		expect(with_('payment')).toEqual([]);
	});
	it("a base's kinds are borrowed too, and a child, which brings its base, brings the borrower", () => {
		expect(with_('item')).toContain('label');
		expect(with_('clip')).toEqual(['item', 'label']);
	});
});

describe("inheritanceCounterparts — what reads the rendered entity's scope (FAM-2)", () => {
	const raw = (name: string, more: RawYaml = {}): RawYaml => ({ entity: { name, plural: `${name}s` }, fields: {}, ...more });
	const refers = (type: string, target: string) => ({
		relationships: { [target]: { type, target, foreign_key: `${target}_id`, ...(type === 'part_of' ? { inverse: 'parts' } : {}) } },
	});
	const entities = [
		raw('reel'),
		raw('clip', { inherits: 'item', ...refers('part_of', 'reel') }),
		raw('photo', { inherits: 'item' }),
		raw('item', { discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['clip', 'photo'], required: true } } }),
		raw('tag', refers('part_of', 'item')),
		raw('tag_note', refers('part_of', 'tag')),
		raw('order', refers('belongs_to', 'item')),
		raw('receipt', refers('belongs_to', 'order')),
	].map((r, i) => parseRaw(r, `e${i}.yaml`));
	const with_ = (name: string) => inheritanceCounterparts(entities, new Set([name]), outside).sort();

	it("an owner brings its part, the part's base, that base's children, parts and referrers; not a referrer's referrer", () => {
		expect(with_('reel')).toEqual(['clip', 'item', 'order', 'photo', 'tag', 'tag_note']);
	});
	it('a base brings its children too, however it was reached', () => {
		expect(with_('item')).toEqual(['clip', 'order', 'photo', 'tag', 'tag_note']);
	});
	it("a field's foreign_key is a referrer too (REF-2): which of its writes are checked is printed in it", () => {
		const byField = [...entities, parseRaw(raw('slip', { fields: { order_ref: { type: 'uuid', foreign_key: 'orders.id' } } }), 'slip.yaml')];
		expect(inheritanceCounterparts(byField, new Set(['order']), outside)).toContain('slip');
	});
	it('a child that is a part brings what follows its base; a child that is not brings its base alone', () => {
		expect(with_('clip')).toEqual(['item', 'order', 'photo', 'reel', 'tag', 'tag_note']);
		expect(with_('photo')).toEqual(['item']);
	});
});

describe("inheritanceCounterparts — a render that says who the tenant is renders the tenant's own table (TEN-2)", () => {
	const refers = (type: string, target: string, foreign_key = `${target}_id`) => ({ type, target, foreign_key, ...(type === 'part_of' ? { inverse: 'parts' } : {}) });
	const raw = (name: string, more: RawYaml = {}): RawYaml => ({ entity: { name, plural: `${name}s` }, fields: {}, ...more });
	const of = (...rels: ReturnType<typeof refers>[]) => ({ relationships: Object.fromEntries(rels.map((r) => [r.foreign_key.replace(/_id$/, ''), r])) });
	const entities = [
		raw('household'),
		raw('task', { tenant_scoped: true, ...of(refers('belongs_to', 'household')) }),
		raw('note', { tenant_scoped: true }),
		raw('member', { tenant_scoped: false, fields: { household_id: { type: 'uuid', foreign_key: 'households.id' } } }),
		raw('address', of(refers('part_of', 'household', 'home_id'))),
		raw('transfer', { tenant_scoped: true, ...of(refers('belongs_to', 'household'), refers('belongs_to', 'household', 'to_household_id')) }),
		raw('delivery', of(refers('belongs_to', 'address'))),
		raw('country'),
	].map((r, i) => parseRaw(r, `e${i}.yaml`));
	const with_ = (name: string, tenantEntity: string | null = 'household') =>
		inheritanceCounterparts(entities, new Set([name]), { tenancyColumn: 'household_id', tenantEntity }).sort();

	it('one that names it brings it, its part, and who can now read a null: not who refers over their own tenant column', () => {
		expect(with_('task')).toEqual(['address', 'delivery', 'household', 'member', 'transfer']);
	});
	it("so does one that is only 'tenant_scoped', and a shared one with the key as a field: either can be what makes it the tenant", () => {
		expect(with_('note')).toEqual(['address', 'delivery', 'household', 'member', 'transfer']);
		expect(with_('member')).toEqual(['address', 'delivery', 'household', 'transfer']);
	});
	it('one with no say in it brings nothing, and neither does any when the tenant is outside the app', () => {
		expect(with_('country')).toEqual([]);
		expect(with_('note', null)).toEqual([]);
	});
});
