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
		expect(msg).toContain("R4 — 'email' declares column 'thread_topic' derived by the match: of relationship 'thread'");
		expect(msg).toContain("'communication' declares field 'thread_topic'");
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

describe('R10 — a tenant_scoped base declares its tenant column NOT NULL', () => {
	it('R10: the tenant column is not declared (it would be emitted nullable)', () => {
		const msg = errorMessages({ communication: (r) => delete r.fields.tenant_id });
		expect(msg).toContain('R10');
		expect(msg).toContain("'communication' is tenant_scoped but does not declare its tenant column 'tenant_id'");
	});

	it('R10: the tenant column is declared nullable', () => {
		const msg = errorMessages({ communication: (r) => (r.fields.tenant_id = { type: 'uuid', nullable: true }) });
		expect(msg).toContain("'communication' declares its tenant column 'tenant_id' as nullable");
	});

	it('R10: the tenant column is adopted from a nullable belongs_to', () => {
		const msg = errorMessages({
			communication: (r) => {
				delete r.fields.tenant_id;
				r.relationships = { tenant: { type: 'belongs_to', target: 'party', foreign_key: 'tenant_id', nullable: true } };
			},
		});
		expect(msg).toContain("adopts 'tenant_id' from its belongs_to 'tenant'");
		expect(msg).toContain('nullable');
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

describe('M1 — match: targets', () => {
	it('M1: a target column the target does not declare', () => {
		const msg = errorMessages({
			communication_part: (r) => (r.relationships.communication.match = { kind: 'category' }),
		});
		expect(msg).toContain('M1');
		expect(msg).toContain("'communication_part.communication' (match → 'communication')");
		expect(msg).toContain("'communication' declares no field or foreign key column 'category'");
	});

	it('M1: a nullable target column', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => (r.fields.kind.required = false),
		});
		// the lookup's kind is now nullable: the role FK's target column must be NOT NULL.
		expect(msg).toContain('M1');
		expect(msg).toContain("'communication_participant_role.kind' is nullable");
	});

	it('M1: the shorthand list matches same-name columns', () => {
		const errors = errorsFor({
			communication_part: (r) => (r.relationships.communication.match = ['kind']),
		});
		expect(errors).toEqual([]);
	});

	it('M1: the shorthand list names a column the target lacks', () => {
		const msg = errorMessages({ communication_part: (r) => (r.relationships.communication.match = ['revision']) });
		expect(msg).toContain("declares no field or foreign key column 'revision'");
	});
});

describe('M2 — the local column is derived, except the discriminator', () => {
	it('M2: the local column is already a declared field', () => {
		const msg = errorMessages({
			communication_participant: (r) => (r.fields.communication_kind = { type: 'string', required: true }),
		});
		expect(msg).toContain('M2');
		expect(msg).toContain("'communication_participant.communication'");
		expect(msg).toContain("local column 'communication_kind'");
	});
	// (the same field is matched by both relationships, so both report it)
	it('M2: the local column is a foreign key column', () => {
		const messages = errorsFor({
			communication_participant: (r) => (r.relationships.communication.match = { party_id: 'kind' }),
		}).map((e) => e.message);
		expect(messages.join('\n')).toContain("local column 'party_id'");
	});

	it('M2: the local column collides with a behavior column', () => {
		const messages = errorsFor({
			communication_participant: (r) => {
				r.behaviors = ['timestamps'];
				r.relationships.communication.match = { created_at: 'kind' };
			},
		}).map((e) => e.message);
		expect(messages.join('\n')).toContain("local column 'created_at'");
		expect(messages.join('\n')).toContain("'timestamps' behavior");
	});

	it('M2 exception, allowed: the entity discriminator whose enum is the target column (choices_of)', () => {
		// communication_part.kind is the discriminator, choices_of: communication.kind, matched on `kind`.
		expect(validateInheritance(loadFamily(), OPTS)).toEqual([]);
	});

	it('M2 exception, refused: the discriminator without the target column\'s enum', () => {
		const msg = errorMessages({
			communication_part: (r) => {
				r.fields.kind = { type: 'enum', choices: ['meeting', 'email', 'message'], required: true };
			},
		});
		expect(msg).toContain('M2');
		expect(msg).toContain("'communication_part.kind' is the discriminator, but its enum is not 'communication.kind'");
		expect(msg).toContain("'choices_of: communication.kind'");
	});

	it('M2 exception, refused: a field that is not the discriminator', () => {
		const msg = errorMessages({
			communication_part: (r) => {
				r.fields.revision = { type: 'enum', choices_of: 'communication.kind', required: true };
				r.relationships.communication.match = { revision: 'kind' };
			},
		});
		expect(msg).toContain('M2');
		expect(msg).toContain("local column 'revision'");
		expect(msg).toContain('own discriminator');
	});
});

describe('M2 — the discriminator exception compares SQL types, not strings', () => {
	it('allowed: a discriminator (choices_of communication.kind) matched against a lookup column that is also choices_of communication.kind', () => {
		const errors = errorsFor({
			communication_part: (r) => {
				r.relationships.role = {
					type: 'belongs_to',
					target: 'communication_participant_role',
					foreign_key: 'role_id',
					match: { kind: 'kind' },
				};
			},
		});
		expect(errors).toEqual([]);
	});

	it('allowed: communication.kind (literal) matched against a lookup column that is choices_of communication.kind', () => {
		const errors = errorsFor({
			communication: (r) => {
				r.relationships = {
					role: {
						type: 'belongs_to',
						target: 'communication_participant_role',
						foreign_key: 'role_id',
						match: { kind: 'kind' },
					},
				};
			},
		});
		expect(errors).toEqual([]);
	});

	it('refused: the discriminator against a non-enum target column names the types, with no choices_of advice', () => {
		const msg = errorMessages({
			communication_part: (r) => {
				r.relationships.role = {
					type: 'belongs_to',
					target: 'communication_participant_role',
					foreign_key: 'role_id',
					match: { kind: 'role' },
				};
			},
		});
		expect(msg).toContain("'communication_part.kind' is the discriminator (enum:communication.kind)");
		expect(msg).toContain("'communication_participant_role.role' is string");
		expect(msg).not.toContain('declare it');
	});
});

describe('M2 — a child\'s derived columns are not available to a match', () => {
	it("a child matching the base's tenant column", () => {
		const msg = errorMessages({
			meeting: (r) => {
				r.relationships.origin = {
					type: 'belongs_to',
					target: 'communication',
					foreign_key: 'origin_id',
					match: { tenant_id: 'tenant_id' },
				};
			},
		});
		expect(msg).toContain('M2');
		expect(msg).toContain("'meeting.origin'");
		expect(msg).toContain("local column 'tenant_id' is already the tenant column 'tenant_id' the child carries from its base 'communication'");
	});

	it("a child matching the base's discriminator", () => {
		const msg = errorMessages({
			transcript_communication_part: (r) => {
				r.relationships.origin = {
					type: 'belongs_to',
					target: 'communication',
					foreign_key: 'origin_id',
					match: { kind: 'kind' },
				};
			},
		});
		expect(msg).toContain("'transcript_communication_part.origin'");
		expect(msg).toContain("local column 'kind' is already the 'kind' column the child carries from its base 'communication_part'");
	});

	it('a role-derived FK column is not available either', () => {
		const msg = errorMessages({
			communication_participant: (r) => {
				r.roles = { attendee: { target: 'party', cardinality: 'one' } };
				r.relationships.communication.match = { attendee_party_id: 'kind' };
			},
		});
		expect(msg).toContain("local column 'attendee_party_id' is already a declared foreign key column");
	});
});

describe('M3 — two relationships may match one column when the types agree', () => {
	it('M3: the same local column matched against columns of different types', () => {
		const msg = errorMessages({
			communication_participant: (r) => {
				// role.role is a string; communications.kind is an enum.
				r.relationships.role.match = { communication_kind: 'role' };
			},
		});
		expect(msg).toContain('M3');
		expect(msg).toContain("'communication_participant' matches the local column 'communication_kind'");
		expect(msg).toContain("'communication' → 'communication.kind'");
		expect(msg).toContain("'role' → 'communication_participant_role.role'");
	});

	it('M3: two relationships on one column with equal types is the §2.4 case 2 (clean)', () => {
		expect(validateInheritance(loadFamily(), OPTS)).toEqual([]);
	});
});

describe('M4 — a matched column is immutable', () => {
	it('M4: on_delete set_null would rewrite the matched column', () => {
		const msg = errorMessages({
			communication_participant: (r) => {
				r.relationships.role.on_delete = 'set_null';
				r.relationships.role.nullable = true;
			},
		});
		expect(msg).toContain('M4');
		expect(msg).toContain("'communication_participant.role' (match → 'communication_participant_role')");
		expect(msg).toContain('set_null');
	});
});

describe('M5 — one Postgres enum type on both sides', () => {
	it('M5: a lookup enum that is its own type, matched against the communication enum', () => {
		const msg = errorMessages({
			communication_participant_role: (r) => {
				r.fields.kind = { type: 'enum', choices: ['meeting', 'email', 'message'], required: true };
			},
		});
		expect(msg).toContain('M5');
		expect(msg).toContain("'communication_participant'");
		expect(msg).toContain("'communication.kind'");
		expect(msg).toContain("'communication_participant_role.kind'");
		expect(msg).toContain('one Postgres type');
	});

	it('M5: a discriminator whose choices_of names a different enum than the match target', () => {
		const msg = errorMessages({
			communication_part: (r) => {
				r.fields.kind = { type: 'enum', choices_of: 'communication_participant_role.kind', required: true };
			},
			communication_participant_role: (r) => {
				r.fields.kind = { type: 'enum', choices: ['meeting', 'email', 'message'], required: true };
			},
		});
		expect(msg).toContain('M5');
		expect(msg).toContain("'communication_part.kind'");
		expect(msg).toContain("'communication_participant_role.kind'");
		expect(msg).toContain("'communication.kind'");
	});
});

describe('inheritanceCounterparts — what a render must also re-render', () => {
	const entities = () => loadFamily();
	// SHAPES-1: an entity's referrers come too (their shapes print its `api:` and scope); each case lists them apart.
	it('a child brings its base; a match: referrer brings its targets', () => {
		// meeting_transcript refers to meeting.
		expect(inheritanceCounterparts(entities(), new Set(['meeting'])).sort()).toEqual(['communication', 'meeting_transcript']);
		// transcript_communication_part refers to communication_participant.
		expect(inheritanceCounterparts(entities(), new Set(['communication_participant'])).sort()).toEqual([
			'communication',
			'communication_participant_role',
			'transcript_communication_part',
		]);
	});
	it("a key that cascades brings its target, whose delete walks what hangs under it (FAM-1); one that does not, does not", () => {
		// transcript → meeting_transcript cascades; participant → communication_participant is `restrict`, the default.
		expect(inheritanceCounterparts(entities(), new Set(['transcript_communication_part'])).sort()).toEqual([
			'communication_part',
			'meeting_transcript',
		]);
	});
	it("a base brings its children (FAM-2) and its referrers; a plain entity brings its referrers; nothing already rendered repeats", () => {
		// email and meeting read its scope; meeting_transcript refers to meeting, email_communication_part to email.
		expect(inheritanceCounterparts(entities(), new Set(['communication'])).sort()).toEqual([
			'communication_note',
			'communication_part',
			'communication_participant',
			'email',
			'email_communication_part',
			'meeting',
			'meeting_transcript',
		]);
		expect(inheritanceCounterparts(entities(), new Set(['email_thread']))).toEqual(['email']);
		expect(inheritanceCounterparts(entities(), new Set(['meeting', 'communication'])).sort()).toEqual([
			'communication_note',
			'communication_part',
			'communication_participant',
			'email',
			'email_communication_part',
			'meeting_transcript',
		]);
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
	const with_ = (name: string) => inheritanceCounterparts(entities, new Set([name])).sort();

	it("an owner brings its part, the part's base, that base's children, parts and referrers; not a referrer's referrer", () => {
		expect(with_('reel')).toEqual(['clip', 'item', 'order', 'photo', 'tag', 'tag_note']);
	});
	it('a base brings its children too, however it was reached', () => {
		expect(with_('item')).toEqual(['clip', 'order', 'photo', 'tag', 'tag_note']);
	});
	it('a child that is a part brings what follows its base; a child that is not brings its base alone', () => {
		expect(with_('clip')).toEqual(['item', 'order', 'photo', 'reel', 'tag', 'tag_note']);
		expect(with_('photo')).toEqual(['item']);
	});
});
