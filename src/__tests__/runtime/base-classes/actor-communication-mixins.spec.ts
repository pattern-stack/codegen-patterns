/**
 * `WithCommunication` / `WithActor` (CAP-3) — statement shape and error paths.
 *
 * The SQL is rendered with `toSQL()` on a real Drizzle client whose pool never
 * connects; round-trips against Postgres (and the scope proof) live in the
 * scaffold integration suite (`test/scaffold/tests/communication-actor.test.ts`).
 */
import { describe, expect, it } from 'bun:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { BaseRepository, type BehaviorConfig } from '../../../../runtime/base-classes/base-repository';
import { tableScope, UNSCOPED } from '../../../../runtime/base-classes/scope-filters';
import { withRequester } from '../../../../runtime/base-classes/tenant-context';
import { WithActor } from '../../../../runtime/base-classes/with-actor';
import { WithCommunication } from '../../../../runtime/base-classes/with-communication';
import type { DrizzleClient } from '../../../../runtime/types/drizzle';

const contacts = pgTable('contacts', { id: uuid('id').primaryKey(), accountId: uuid('account_id') });
const people = pgTable('people', { id: uuid('id').primaryKey(), tenantId: uuid('tenant_id') });
const accounts = pgTable('accounts', { id: uuid('id').primaryKey() });
const meetings = pgTable('meetings', {
	id: uuid('id').primaryKey(),
	userId: text('user_id'),
	hostContactId: uuid('host_contact_id'),
});
const meetingContacts = pgTable('meeting_contacts', {
	meetingId: uuid('meeting_id').notNull(),
	contactId: uuid('contact_id').notNull(),
});

/** The link's scope, as the generated manifest carries it: here its actor is tenant-scoped (LINK-1). */
const meetingContactsScope = tableScope(meetingContacts, {
	tenantScoped: false,
	softDelete: false,
	userTracking: false,
	ends: [
		{
			table: people,
			key: 'contactId',
			scope: { tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: false },
		},
	],
});

type Meeting = typeof meetings.$inferSelect;

// A pool that is never queried — `toSQL()` renders without connecting.
const db: DrizzleClient = drizzle({ client: new Pool({ connectionString: 'postgres://unused' }) });

class MeetingRepository extends WithCommunication(BaseRepository<Meeting, typeof meetings>) {
	readonly table = meetings;
	protected override readonly behaviors: BehaviorConfig = {
		timestamps: false,
		softDelete: false,
		userTracking: false,
	};
	override readonly communicationConfig = {
		roles: {
			host: { cardinality: 'one', target: 'contact', column: 'hostContactId' },
			attendees: {
				cardinality: 'many',
				target: 'contact',
				via: { scope: meetingContactsScope, self: 'meetingId', target: 'contactId' },
			},
		},
	} as const;
	constructor() {
		super(db);
	}
}

class GroupAccountRepository extends WithActor(BaseRepository<typeof accounts.$inferSelect, typeof accounts>) {
	readonly table = accounts;
	override readonly actorConfig = {
		kind: 'group',
		members: { scope: tableScope(contacts, UNSCOPED), foreignKey: 'accountId' },
	} as const;
	constructor() {
		super(db);
	}
}

class IndividualContactRepository extends WithActor(BaseRepository<typeof contacts.$inferSelect, typeof contacts>) {
	readonly table = contacts;
	override readonly actorConfig = { kind: 'individual' } as const;
	constructor() {
		super(db);
	}
}

const whereSql = (table: typeof accounts | typeof contacts, predicate: ReturnType<GroupAccountRepository['memberPredicate']>) =>
	db.select().from(table).where(predicate(table)).toSQL();

describe('WithCommunication', () => {
	it('findByRole on an undeclared role rejects, naming the declared roles', async () => {
		// @ts-expect-error — an undeclared role is a compile error; this pins the runtime guard
		await expect(new MeetingRepository().findByRole('organizer', 'c1')).rejects.toThrow(
			"MeetingRepository: no role 'organizer'. Declared roles: host, attendees.",
		);
	});

	it('a repository whose config was never generated says so', async () => {
		class Bare extends WithCommunication(BaseRepository<Meeting, typeof meetings>) {
			readonly table = meetings;
			constructor() {
				super(db);
			}
		}
		await expect(new Bare().participants('m1')).rejects.toThrow(/has no roles/);
	});
});

// LINK-1: a many-role goes through a link table, so both reads apply the link's scope to it.
describe("WithCommunication reads a many-role under its link's scope", () => {
	class RenderingRepository extends MeetingRepository {
		roleSql(actorId: string) {
			const q = (this as never as { rolePredicate(role: string, id: string): never }).rolePredicate('attendees', actorId);
			return db.select().from(meetings).where(q).toSQL();
		}
		participantsSql(id: string) {
			const self = this as never as { participantsBranch(role: string, edge: unknown, id: string): { toSQL(): { sql: string; params: unknown[] } } };
			return self.participantsBranch('attendees', this.communicationConfig.roles.attendees, id).toSQL();
		}
	}
	const T1 = '11111111-1111-4111-8111-111111111111';
	const endInScope =
		'exists (select 1 from "people" where (("people"."id" = "meeting_contacts"."contact_id") and ("people"."tenant_id" = $';

	it("findByRole and participants both require the actor to be in the caller's tenant", async () => {
		await withRequester({ userId: 'u1', organizationId: null, tenantId: T1 }, async () => {
			const byRole = new RenderingRepository().roleSql('c1');
			expect(byRole.sql).toContain(endInScope);
			expect(byRole.params).toEqual(['c1', T1]);
			const participants = new RenderingRepository().participantsSql('m1');
			expect(participants.sql).toContain(endInScope);
			expect(participants.params).toContain(T1);
		});
	});
});

describe('WithActor.memberPredicate', () => {
	it('individual → the identity predicate over its own table', () => {
		const repo = new IndividualContactRepository();
		const q = whereSql(contacts, repo.memberPredicate('c1'));
		expect(q.sql).toBe('select "id", "account_id" from "contacts" where "contacts"."id" = $1');
		expect(q.params).toEqual(['c1']);
	});

	it('group → EXISTS over the member table, correlated to this row — one statement', () => {
		const repo = new GroupAccountRepository();
		const q = whereSql(accounts, repo.memberPredicate('c1'));
		expect(q.sql).toBe(
			'select "id" from "accounts" where exists (select 1 from "contacts" where (("contacts"."account_id" = "accounts"."id") and ("contacts"."id" = $1)))',
		);
		expect(q.params).toEqual(['c1']);
	});

	it("group → the member is read under its own scope: a user's, as that user, or refused (USER-1)", async () => {
		const owned = pgTable('owned_people', { id: text('id').primaryKey(), userId: text('user_id'), accountId: text('account_id') });
		class OwnedMembersRepository extends WithActor(BaseRepository<typeof accounts.$inferSelect, typeof accounts>) {
			readonly table = accounts;
			override readonly actorConfig = {
				kind: 'group',
				members: { scope: tableScope(owned, { ...UNSCOPED, userTracking: true }), foreignKey: 'accountId' },
			} as const;
			constructor() {
				super(db);
			}
		}
		const find = () => whereSql(accounts, new OwnedMembersRepository().memberPredicate('p1'));
		expect(find).toThrow(/^OwnedMembersRepository \(members\): No requester context active/);
		await withRequester({ userId: 'u1' }, async () => {
			expect(find().sql).toContain('"owned_people"."id" = $1) and ("owned_people"."user_id" = $2)');
			expect(find().params).toEqual(['p1', 'u1']);
		});
	});

	it('an Actor without config says what to declare', () => {
		class Bare extends WithActor(BaseRepository<typeof accounts.$inferSelect, typeof accounts>) {
			readonly table = accounts;
			constructor() {
				super(db);
			}
		}
		expect(() => new Bare().memberPredicate('x')).toThrow(/config: \{ Actor: \{ kind: individual \| group \} \}/);
	});
});
