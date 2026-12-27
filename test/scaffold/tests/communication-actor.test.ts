/**
 * CAP-3 — `WithCommunication` / `WithActor` against real Postgres.
 *
 * The repositories below extend the REAL runtime bases and mixins and carry the
 * config literal codegen emits for the capability smoke's fixture (the smoke
 * proves that literal type-checks against the mixin; this proves the SQL):
 *
 *   meeting  patterns: [Activity, Communication]
 *            roles: host (one → contact), attendees (many via junction → contact),
 *                   about (one → account)
 *   contact  Actor: individual
 *   account  Actor: group, members: its has_many contacts
 *
 * The meeting repository is `userTracking` + `strict`, so every read needs an
 * ambient requester (ADR-042) and a second user must see nothing (charter I3).
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { test, expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import type * as Schema from '../schema';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

type CapMeeting = typeof Schema.capMeetings.$inferSelect;
type CapContact = typeof Schema.capContacts.$inferSelect;
type CapAccount = typeof Schema.capAccounts.$inferSelect;
type Row = { id: string };

type Setup = typeof import('./setup');

// The repositories are declared inside `beforeAll` (their tables come from a
// dynamic import — `../schema` needs the generated scaffold), so they are
// untyped here, as in the other scaffold suites.
let meetingRepo: any;
let contactRepo: any;
let accountRepo: any;
let openDayRepo: any;
let withUserScope: typeof import('../../../runtime/base-classes/tenant-context')['withUserScope'];
let withRequester: typeof import('../../../runtime/base-classes/tenant-context')['withRequester'];
let schema: typeof Schema;
let db: ReturnType<Setup['getTestDb']>;
let truncateAll: Setup['truncateAll'];
let closeDb: Setup['closeDb'];

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  // The RUNTIME classes, by path. `@shared/base-classes/base-repository`
  // resolves scaffold-first to a hand-written stub with a drifted contract (see
  // its header, #603) that has no `scopeAnd` / `col` for a mixin to use.
  const { ActivityEntityRepository } = await import('../../../runtime/base-classes/activity-entity-repository');
  const { BaseRepository } = await import('../../../runtime/base-classes/base-repository');
  const { WithCommunication } = await import('../../../runtime/base-classes/with-communication');
  const { WithActor } = await import('../../../runtime/base-classes/with-actor');
  const { tableScope, UNSCOPED } = await import('../../../runtime/base-classes/scope-filters');
  ({ withRequester, withUserScope } = await import('../../../runtime/base-classes/tenant-context'));
  schema = await import('../schema');
  const setup = await import('./setup');
  ({ truncateAll, closeDb } = setup);
  db = setup.getTestDb();
  const { capMeetings, capContacts, capAccounts, capMeetingContacts, capMeetingGuests, tenantEntities } = schema;

  class MeetingRepository extends WithCommunication(ActivityEntityRepository<CapMeeting, typeof capMeetings>) {
    readonly table = capMeetings;
    protected override readonly behaviors = { timestamps: true, softDelete: false, userTracking: true };
    protected override readonly scopeEnforcement = 'strict' as const;
    override readonly communicationConfig = {
      roles: {
        host: { cardinality: 'one', target: 'contact', column: 'hostContactId' },
        attendees: {
          cardinality: 'many',
          target: 'contact',
          via: { scope: tableScope(capMeetingContacts, UNSCOPED), self: 'capMeetingId', target: 'capContactId' },
        },
        about: { cardinality: 'one', target: 'account', column: 'aboutAccountId' },
      },
    } as const;
  }

  // LINK-1: a meeting anyone may read, whose guests each belong to one tenant. The link's scope is the guest's.
  const guestLinks = tableScope(capMeetingGuests, {
    tenantScoped: false,
    softDelete: false,
    userTracking: false,
    enforcement: 'lenient',
    ends: [
      {
        table: tenantEntities,
        key: 'guestId',
        scope: { tenantScoped: true, tenantColumn: 'tenantId', softDelete: true, userTracking: false, enforcement: 'strict' },
      },
    ],
  });
  class OpenDayRepository extends WithCommunication(BaseRepository<CapMeeting, typeof capMeetings>) {
    readonly table = capMeetings;
    override readonly communicationConfig = {
      roles: {
        guests: {
          cardinality: 'many',
          target: 'guest',
          via: { scope: guestLinks, self: 'capMeetingId', target: 'guestId' },
        },
      },
    } as const;
  }

  class ContactRepository extends WithActor(BaseRepository<CapContact, typeof capContacts>) {
    readonly table = capContacts;
    override readonly actorConfig = { kind: 'individual' } as const;
  }

  class AccountRepository extends WithActor(BaseRepository<CapAccount, typeof capAccounts>) {
    readonly table = capAccounts;
    override readonly actorConfig = {
      kind: 'group',
      members: { table: capContacts, foreignKey: 'capAccountId' },
    } as const;
  }

  meetingRepo = new MeetingRepository(db);
  contactRepo = new ContactRepository(db);
  accountRepo = new AccountRepository(db);
  openDayRepo = new OpenDayRepository(db);
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const ALICE = 'user-alice';
const BOB = 'user-bob';
const asAlice = <T>(fn: () => Promise<T>) => withUserScope(ALICE, null, fn);
const asBob = <T>(fn: () => Promise<T>) => withUserScope(BOB, null, fn);

/** acme (group) ⊃ {ann, ben}; cat is on her own. One meeting, owned by Alice. */
async function seed() {
  const acme = await accountRepo.create({ name: 'Acme' });
  const other = await accountRepo.create({ name: 'Other' });
  const ann = await contactRepo.create({ email: 'ann@acme.test', capAccountId: acme.id });
  const ben = await contactRepo.create({ email: 'ben@acme.test', capAccountId: acme.id });
  const cat = await contactRepo.create({ email: 'cat@solo.test', capAccountId: null });
  const meeting = await asAlice(() =>
    meetingRepo.create({
      userId: ALICE,
      title: 'Kickoff',
      hostContactId: ann.id,
      aboutAccountId: acme.id,
    }),
  );
  await db.insert(schema.capMeetingContacts).values([
    { capMeetingId: meeting.id, capContactId: ben.id },
    { capMeetingId: meeting.id, capContactId: cat.id },
  ]);
  return { acme, other, ann, ben, cat, meeting };
}

d('WithCommunication.findByRole', () => {
  test("many-role: findByRole('attendees', contactId) returns the meeting", async () => {
    const { ben, cat, ann, meeting } = await seed();
    for (const attendee of [ben, cat]) {
      const found = await asAlice(() => meetingRepo.findByRole('attendees', attendee.id));
      expect(found.map((m: Row) => m.id)).toEqual([meeting.id]);
    }
    // The host is not an attendee.
    expect(await asAlice(() => meetingRepo.findByRole('attendees', ann.id))).toEqual([]);
  });

  test("one-role: findByRole('host', contactId) returns the meeting", async () => {
    const { ann, ben, acme, meeting } = await seed();
    const hosted = await asAlice(() => meetingRepo.findByRole('host', ann.id));
    expect(hosted.map((m: Row) => m.id)).toEqual([meeting.id]);
    expect(await asAlice(() => meetingRepo.findByRole('host', ben.id))).toEqual([]);
    const about = await asAlice(() => meetingRepo.findByRole('about', acme.id));
    expect(about.map((m: Row) => m.id)).toEqual([meeting.id]);
  });

  test('a second scope sees nothing (charter I3)', async () => {
    const { ann, ben } = await seed();
    expect(await asBob(() => meetingRepo.findByRole('attendees', ben.id))).toEqual([]);
    expect(await asBob(() => meetingRepo.findByRole('host', ann.id))).toEqual([]);
  });

  test('no ambient scope on a strict repository throws — it never reads unscoped', async () => {
    const { ann } = await seed();
    await expect(meetingRepo.findByRole('host', ann.id)).rejects.toThrow(/No requester context/);
  });

  test('an undeclared role throws', async () => {
    const { ann } = await seed();
    await expect(asAlice(() => meetingRepo.findByRole('organizer', ann.id))).rejects.toThrow(
      /no role 'organizer'/,
    );
  });
});

d('WithCommunication.participants', () => {
  test('every role, as ids, in one statement', async () => {
    const { ann, ben, cat, acme, meeting } = await seed();
    const participants = await asAlice(() => meetingRepo.participants(meeting.id));
    const key = (p: { role: string; id: string }) => `${p.role}:${p.id}`;
    expect(participants.map(key).sort()).toEqual(
      [
        `about:${acme.id}`,
        `attendees:${ben.id}`,
        `attendees:${cat.id}`,
        `host:${ann.id}`,
      ].sort(),
    );
    expect(participants.find((p: { role: string }) => p.role === 'about')).toEqual({
      role: 'about',
      target: 'account',
      id: acme.id,
    });
  });

  test('an unset one-role contributes nothing', async () => {
    const { meeting } = await seed();
    await asAlice(() => meetingRepo.update(meeting.id, { hostContactId: null }));
    const participants = await asAlice(() => meetingRepo.participants(meeting.id));
    expect(participants.some((p: { role: string }) => p.role === 'host')).toBe(false);
  });

  test('a second scope sees no participants — from any branch (charter I3)', async () => {
    const { meeting } = await seed();
    expect(await asBob(() => meetingRepo.participants(meeting.id))).toEqual([]);
  });
});

d('WithActor.memberPredicate', () => {
  test('group: the accounts a contact belongs to', async () => {
    const { acme, ben, cat } = await seed();
    const ofBen = await accountRepo.list({ where: accountRepo.memberPredicate(ben.id) });
    expect(ofBen.map((a: Row) => a.id)).toEqual([acme.id]);
    expect(await accountRepo.list({ where: accountRepo.memberPredicate(cat.id) })).toEqual([]);
  });

  test('individual: the identity predicate', async () => {
    const { ann } = await seed();
    const self = await contactRepo.list({ where: contactRepo.memberPredicate(ann.id) });
    expect(self.map((c: Row) => c.id)).toEqual([ann.id]);
  });
});

// K-11 (LINK-1): the junction a many-role goes through is a link table, so it is read under the link's scope.
d("a many-role reads only the links the caller's scope reaches", () => {
  const TENANT_A = '11111111-1111-4111-8111-111111111111';
  const TENANT_B = '22222222-2222-4222-8222-222222222222';
  const asTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    withRequester({ userId: ALICE, organizationId: null, tenantId }, fn);

  test("participants and findByRole skip another tenant's guest, and a soft-deleted one", async () => {
    const [openDay] = await db.insert(schema.capMeetings).values({ title: 'Open day' }).returning();
    const [mine, gone, theirs] = await db
      .insert(schema.tenantEntities)
      .values([
        { name: 'Ann', tenantId: TENANT_A },
        { name: 'Left', tenantId: TENANT_A, deletedAt: new Date() },
        { name: 'Ben', tenantId: TENANT_B },
      ])
      .returning();
    await db
      .insert(schema.capMeetingGuests)
      .values([mine!, gone!, theirs!].map((guest) => ({ capMeetingId: openDay!.id, guestId: guest.id })));

    await asTenant(TENANT_A, async () => {
      expect((await openDayRepo.participants(openDay!.id)).map((p: Row) => p.id)).toEqual([mine!.id]);
      expect((await openDayRepo.findByRole('guests', mine!.id)).map((m: Row) => m.id)).toEqual([openDay!.id]);
      // A match here would say that B's guest came.
      expect(await openDayRepo.findByRole('guests', theirs!.id)).toEqual([]);
      expect(await openDayRepo.findByRole('guests', gone!.id)).toEqual([]);
    });
  });
});
