# PEOPLE-1: people's names on rows (`seen_through: membership`)

**Status:** being built, in two halves (the generator; the runtime and identity). Read at `73042c73d`; one critique ran a prototype of the runtime on Postgres, and what it settled is in here.
**Stands on:** `TEN-2.md`, `REF-2.md`, `SHAPES-1.md`, `ID-1.md`. **Changes:** ADR-044 §7 (its revision of 2026-09-20) gets a dated note.

## The problem

`purchase.paid_by` is a `belongs_to: user`. `user` is `api: false`, so every answer leaves `paidBy` out, and a write takes any user's id, a stranger's too.

```yaml
# entities/identity/user.yaml
seen_through: membership        # new, top level. shapes.reference: [display_name] and api: false are there already
```

One key says two things: **whom a request may see** (people with a membership in the workspace it names), and that **a reference to one of them is shown**
although `user` has no way in. `GET /purchases/:id` then has `"paidBy": { "id": "…", "displayName": "Bob" }`. Somebody who left, or was never there, reads
`paidBy: null`, and `paidById` stays.

## 1. The scope

`ScopeConfig` (`runtime/base-classes/scope-filters.ts`) and `ScopeConfigLiteral` (`src/emitters/relations/scope.ts`) gain `seenThrough`, printed in the manifest:

```ts
export const USERS_SCOPE = tableScope(schema.users, { tenantScoped: false, softDelete: false, userTracking: false,
  seenThrough: { table: schema.memberships, key: 'userId', scope: { tenantScoped: true, tenantColumn: 'workspaceId', softDelete: false, userTracking: false } } });
```

- It is a type of its own, not a `LinkEnd`: `key` is the **membership's** column, not this row's.
- `scope` is the membership's own scope, **with the tenant axis always on**. Identity's `membership` is `tenant_scoped: false`, so its derived scope is `null`, and that printed as it is
  would show everybody who is in any workspace.
- **Where the workspace comes from:** the request's `tenantId`, compared with the membership's column. `user` needs none. The column is the membership's own tenant column when it is
  `tenant_scoped`, else its one key onto the tenant's entity (`tenantEntityName`, TEN-2): `workspace_id`.
- **What it prints:** `exists (select 1 from "memberships" where "memberships"."user_id" = <users>."id" and "memberships"."workspace_id" = $1)`, and `deleted_at is null` for a membership with
  `soft_delete`. The unique `(workspace_id, user_id)` serves it. It is the last condition in `scopeConditions`.

**Who is asked.** One function, in this order:

| Requester | Sees |
|---|---|
| none at all | throws, as every scoped table does (`requireRequester`) |
| inside `withAllTenants` | everybody |
| names a workspace, whoever asks: a person of any `scope`, a superuser, a job (`systemActor(id)`), a key with a role and no person | its members, **and themselves** (`or "users"."id" = $n`, only when the requester has a `userId`) |
| the app itself with none: `systemActor(undefined)` **and `systemActor(null)`** (`isTheAppItself`) | everybody |
| a person with none, or `tenantId: null`; a superuser and `'org'` too | themselves |
| a key with a role and no person that names none; and whoever names neither a person nor a role (`namesNobody`), with a workspace or without | nobody (`false`) |

**"And themselves"** is for somebody who works in a workspace without a membership (support staff, or whoever an app's own sign-in lets in): without it a write with their own id is a 422, and
where `belongs_to: user` is on `user_id` with `user_tracking`, each of their creates. It shows nobody anything new.

`null` must not mean "the null partition" here: **the documented sign-in runs as `systemActor(null)`** (the entry skill's page, and three smoke fixtures). If it saw nobody, `findByEmail` would answer
null for somebody who has an account, and the `create` after it would be a 409. The app itself is known by its mark, not by `scope: 'superuser'`, which a person can have.

**Every place that reads a scope:**

| Place | What it must do |
|---|---|
| `isUnscoped` (`scope-filters.ts:218`), `isUnscopedConfig` | Know the key. Else the scoped client leaves `db.query.users` open (`scoped-client.ts:181`) and no hop gets a `where` |
| `scopeConditions`, `SAME_CONDITION` | A row each; the second by object identity, as `ownerScope` |
| `hopScope`, `inScope`, `readableAmong` (`base-repository.ts:1556`) | Nothing: they go through `scopeFilter` |
| `scopeConfigFor` (`base-repository.ts:1224`), `BehaviorConfig` | **An explicit list of keys: one left out is dropped without a word, and the repository reads everybody** |
| `entity-locals.js:2240`, `repository.ejs.t:493` | `behaviors.seenThrough: USERS_SCOPE.seenThrough`, the same object |
| `emit-manifest.ts:37` | Print it |
| `withoutLifecycle` | Leave it **whole**, the membership's `softDelete` too: that is who left, not the person's lifecycle. A test holds it |
| `canDropRow` (`besidesItsTenant`) | Yes, by `isUnscopedConfig`. This puts `belongs_to: user` on REF-2's list, and makes the hop nullable (`hopCanDropTarget`) |
| `FOLLOWS` / `followedScopes` | The membership's table, or a feed that follows a person stops moving (SYNC-1) |
| `hasTenantAxis`, `hasUserAxis` | **Skip it.** Both walk `followedScopes`. A person is no one tenant's; and "one user's rows" would tell every link onto `user` to write `user_tracking` (`validate-links.ts:111`) |
| `entity-locals.js:2252` (`scopeHasUserAxis`) | Asks another question, may an upsert find a row that is hidden, and needs yes: `hasUserAxis` or a `seenThrough` at any level |
| `scope-steps.ts`, `inheritanceCounterparts` | `user` reads `membership`'s scope: a changed `membership.yaml` renders `user` and its referrers again. `scope-steps.test.ts` holds the two walks together |
| `runtime/sync/feed-rule.ts` (`TESTS`) | `"id" IN (SELECT "user_id" FROM "memberships" WHERE "workspace_id" = $1)`. No workspace: `MissingTenantIdError`; `null` and `withAllTenants`: refused as today. A caller who names a workspace and nobody (`namesNobody`) reads no person, so it is refused too (`names_nobody`). It may leave "themselves" out: narrower than a read, never wider |
| `custom-fields.ts` (`readable`) | It asks the target's scope with the **record's** tenant, on purpose, and `seenThrough` would ask the caller's. So `custom_fields.references` **refuses** an entity with `seen_through` (`validate-custom-fields.ts`) |
| `derived/links.ts` | It asks `hasTenantAxis` / `hasUserAxis`: right by the "skip it" row |
| `validate-custom-fields.ts` | **Not right by it** (found by the attack): a person's `eav: true` values would count as nobody's, and the value table would stay open to every tenant. It asks `hasSeenThrough` too, and closing the table is the only way out |
| `derived/sync/feeds.ts` (`rowsRead`) | Walks `followedScopes`: right once `FOLLOWS` has the key |
| the generated browser client | Nothing: it leaves `api: false` entities out. Its types get `paidBy` in a later step |

**What follows the person.** A part of `user` is now read only with them, and a link with an end on `user` (`project` and `user`) is hidden once they leave, and comes back if they do. Both are PART-2 and LINK-1 as they are.

**Writes to `user` itself.** By id: the same rule, so somebody else's is a 404. An upsert that finds a hidden person is `OutOfScopeWriteError`. Inside `withAllTenants` a write by id is allowed, unlike for a
tenant's row: a person is in several workspaces, so there is none to name. A create asks nothing.

## 2. The membership's own key

`membership.user_id` is what makes a person visible, so it can't ask whether they already are. Asked as REF-2 has it, nobody could be added, and an app's own first member (`CONSUMER-SETUP.md`, "A new person's first
minute") would be a 422. **In `checkedReferencesOf`, the key that `seen_through` reads is asked `user`'s scope without `seenThrough`** (its `soft_delete`, say), and is no entry when nothing is left.

- So an id that names nobody is the database's 422 and a stranger's is written. That is adding by id without asking, accepted, and written down in `identity.md`.
- That hop's type is **always "or null"**, `tenant_scoped` or not: never wrong, and one rule.

## 3. What breaks when `user` has a scope

No template calls the user repository by name. In `runtime/subsystems/identity/` there are three uses, printed in `emit-composition.ts` (`composeWorkspaces`, `:1237`):

| Caller | Today | After |
|---|---|---|
| `addMember`: `users.findById` (`workspace-service.ts:172`) | finds anybody | **inside `withAllTenants`**, or every add is a 404. Only this look-up |
| `me()`: `ownRow` | the caller's row | nothing: everybody sees themselves (section 1), in any workspace or none, also somebody just removed, with a warm cache |
| `listMembers`: `memberRows`, through `with: { user }` | each member | the same rows. The type gains `null`: leave such a row out, so the answer's type stays |
| `lockedMembership`, `ownersForUpdate`, `changeRole`, `removeMember`, `listMine` | read `memberships` and `workspaces` alone | nothing |
| the resolver and its cache | `memberships` alone, as `systemActor(undefined)` | nothing |
| `createWorkspace` | see section 4 | |

- **Sign-in** through the service as `systemActor(null)` works, and so does one that runs in the requester step.
- **Code with no requester throws, wherever it names a person**: `repositories.user`; any **write** that names one, on an entity with no scope of its own too (`create({ paidById })`; the same row without it is
  written); and any **read** whose `with` has that hop. An event subscriber has no requester, so this is a real caller: it says `systemActor(<workspace>)` or `systemActor(null)`. The service already refused `user.create` with no actor.
- **The auth starter's `connection`** has `user_tracking` and no key onto `user`: nothing changes.
- **A job for a workspace** that mails the payer finds nobody once they have left. `withAllTenants` around that one read is the way, and the changelog says so.
- **The first-minute page** has a plain `user_id` and no `user` entity: nothing changes.

## 4. A fault that is there already: the first membership

**Run at `73042c73d`:** with identity and one `tenant_scoped` entity, `checkedReferencesOf('membership')` lists `workspaceId` under the workspace's whole scope. `createWorkspace` creates the membership as
its creator, who names no workspace (or another). **Read, not run:** the check then throws `MissingTenantIdError` (or answers 422), so `POST /workspaces` fails. `a0ce7e41f` (REF-2's mend) changed the same file after; not looked at.
The mend belongs to REF-2, whatever becomes of this spec: write the membership inside `withTenantScope(created.id, …)`, as the first-minute code does.

## 5. The reference is shown

`exposedEntity` (`src/derived/shapes/index.ts:157`) says yes for a target with a way in, **or, on a `reference` hop, with `seen_through`**. A part of the person stays as it is.

| Reader | Change |
|---|---|
| `shapes.mjs:103`: REST's `detailed` and `summary` (lists), tRPC, the output schemas; `src/derived/rows/project.ts:92` | none, they read `exposed` |
| MCP's description, `src/derived/api/describe.ts:130` | It also asks that this way in has the target (`named`), so the tool would answer `paidBy` and not say so. A reference that is shown needs no name there |
| `?include=paidBy`, `build-includes.ts:247` | **none: it asks `waysInOf`, and stays refused.** An include gives the whole row, email included |
| `src/derived/api/encrypted.ts` | It skips an entity with no way in. An encrypted column in the `shapes.reference` of a `seen_through` entity is refused |
| `neighbours.ts` | its message says `api: false` is "which every read leaves out": no longer true of a person, so it says so for the others only |
| `ACCESS.md` (`also-shown.ts:51`) | none: it lists every key's target already, shown or not, so its line becomes true. Pin it in a test |

- **No email, by any way.** The columns are `shapes.reference` (the id alone when there is none). Filters, sort and search take the entity's own columns. The 422 names the id that was sent and `users`, no more.
- **That holds for `api: false` alone.** With `api: true` on such an entity, `GET /users` lists the workspace's members in whole rows, and a `POST` or `PATCH` with somebody's `email` is a 409 that tells it is taken, by anybody
  in the app. Whoever creates a person gets a 404 reading them back until there is a membership. The author's choice, in one line of `yaml-reference.md`.
- **The semantic model isn't scoped by it.** `generate: { semantic: true }` lists `user` with its columns, and by SEM-2 whom a query may count is the app's to say. An app that serves such queries
  gives `user` a resolver that lists the workspace's members' ids, and never calls them shared by every tenant. In `yaml-reference.md`.
- **A kind of a person** (`staff`, `inherits: user`) is scoped through its base, and `exposedEntity` reads its base's key too, so a reference to it is shown.
- Every other `api: false` target is dropped as today. `entity new` says so once per key: `purchase.paid_by: 'user' is api: false, so no answer shows it. If its rows are people, 'seen_through:' on 'user' shows their reference.` Only for an entity that has a way in itself, and not for a part's owner.

## 6. Writes: `belongs_to: user` is checked

REF-2 does it with no code of its own: a stranger's id, somebody's who left and an unknown one are one 422, byte for byte.

| Key | |
|---|---|
| `user_tracking`'s own `user_id` | No foreign key, so not checked, as today. Where the app also declares `belongs_to: user` on it, it is: a person's own id passes while they are a member, or name no workspace |
| `membership.invited_by` | A plain uuid with no `foreign_key:`: never asked, never shown |
| a to-one role onto `user`, a field's `foreign_key: users.id` | Checked. A role is shown too; a field is no hop |
| a row whose person has left | Any other column is changed, and the whole row sent back: 200 (REF-2 §5). Moved to a second person who left: 422 |
| a job in a workspace | The same 422 for somebody who isn't a member |
| **a sync** (it runs as `systemActor(workspace)`) | Names a person by **local id** only. A **new** row for somebody who left is one failed item that says who and why in plain words; a row that has them already is still updated, and keeps their id. A person named by external id can't happen: section 7 refuses `pattern: Integrated` |
| what a rule reads | `personNotMember(err)` (`runtime/db-constraint-errors.ts`), through the `cause` chain: `{ person: <the id sent>, row: <the row's id, or its external id in a sync; else null> }`, from the error's `reason: 'person_not_member'`. The same for all three, and in no HTTP answer |
| `cross_tenant: true` | Refused as today (`validate-references.ts:253`): there is no way to say "anybody" in YAML |

## 7. An app with its own `user` and `member`

`seen_through: member` works on Nest and on Hono when `member` has one `belongs_to` onto this entity and a tenant column, both NOT NULL. Until the key is written nothing changes. `member` keeps its own routes.
The rules go in `src/parser/validate-people.ts` (across files) and the entity schema (one file). Refused, each naming both entities:

| YAML | Message, after `'user' seen_through: '<x>'` |
|---|---|
| no such entity | `no entity has that name. Entities: …` |
| a link (`pattern: Junction`) | `is a link. Its rows are read only with the person, who would be read only with it. Make it an entity with a belongs_to to each.` |
| a kind (`inherits:`) | `is a kind of '<base>': name an entity with a table of its own.` |
| no `belongs_to: user` / two | `has no belongs_to to 'user', so it says of nobody that they belong.` / `has two ('user', 'invited_by'), and one must say who the member is. Make the other a plain uuid field.` |
| that key nullable | `'user_id' can be NULL: remove 'nullable: true'.` |
| no tenant column | `doesn't say whose member somebody is. Write 'tenant_scoped: true' on it, or give it a belongs_to to the tenant's entity.` And where TEN-2 finds no such entity: `If '<workspace>' is the tenant, write 'tenancy: { column: workspace_id }'.` |
| a nullable tenant column | `some of its rows are in no workspace (nullable: true): remove it.` |
| `user_tracking` on it, or on a row it follows | `each of its rows is read by one person, so everybody would see only themselves.` |
| a part of `user`, at any depth | `is read only with 'user', which would be read only with it.` |
| **on an entity** that is `tenant_scoped`, the tenant or a part of it, has `user_tracking`, or is a part | `'<e>' already says who reads it ('<that line>'): remove 'seen_through'.` |
| on an entity with `pattern: Integrated` | `is synced from another system (pattern: Integrated). Most people there have no '<x>' row, so a sync would not find them again and would lose them. Remove 'seen_through', or sync them into an entity of their own.` |
| on a kind | `write it on its base '<base>', whose rows its rows are.` |

Refused too: `seen_through` naming the tenant itself (`is the tenant itself, so it says nothing of who belongs to it.`); a membership with two keys onto the tenant's entity and no `tenant_scoped`
(`points at '<workspace>' more than once`); an app's own pattern that extends `Integrated`, as `Integrated` is. A to-one role onto the person counts as a key when "two" are counted. A field's `foreign_key:` onto the tenant
isn't taken as the tenant column: that is a relationship, or `tenant_scoped`. The whole text of each message is in `membershipOf` (`src/schema/people.ts`) and `validate-people.ts`.

A `member` with `soft_delete` is fine: a deleted one has left. SQLite prints no scopes, so there the key is checked and does nothing, as `tenant_scoped`.

**Identity in an app whose tenant column isn't `workspace_id`** gets the "no tenant column" error at the next `entity new`, where TEN-2 only warns (run: with `tenant_id`, no entity is the tenant). Either line mends it.

## 8. The upgrade

The vendored `user.yaml` is the app's, so nothing changes until its author adds `seen_through: membership`, and `shapes: { reference: [display_name] }` if it is missing. `entity new`'s line in section 5 tells them. No migration. The changelog and `identity.md` say:

- **A name goes when somebody leaves.** An app that keeps it writes it on its row: `paid_by_name: { type: string, nullable: true }`.
- Old rows that name a stranger read null. To find them: `select p.id from purchases p left join memberships m on m.user_id = p.paid_by_id and m.workspace_id = p.workspace_id where p.paid_by_id is not null and m.id is null;`
- Code that reads users for no workspace, or mails people who left, says `withAllTenants`; code with no requester that reads or **writes** a row naming a person says `systemActor(null)` or `systemActor(<workspace>)`.
- **`userId` must be the `id` of the person's row.** "Themselves" compares the two: with a sign-in that answers another id (`auth0|ann`), a read of people fails in Postgres.
- An app's own `member` keeps its unique on the pair (`docs/CONSUMER-SETUP.md`): without one somebody may be a member twice, and removing one row leaves them in sight.

**What left the pages**, when this met the entry skill (2026-12-27): identity.md's "A row that points at a person" with its `AssignService`, and "the write takes any user's id" in
`on-hono.md` and the modelling skill. All three now point at identity.md's "People on your rows".

## 9. Tests

Ann and Bob are in one workspace, Cy in another, Dan has left Ann's, Eve is in both. "Broken" is the line to take out and see it fail.

| Test | Broken |
|---|---|
| **Runtime, on Postgres** (`test/scaffold/tests/people.test.ts`): each row of section 1's table, as a root read, a hop and `db.query.users` by hand | the branch for `systemActor(null)`; the key in `scopeConfigFor`; the key in `isUnscoped` |
| Eve naming one workspace sees that one's people only | the tenant axis in the membership's scope |
| `withoutLifecycle` keeps a deleted membership a departure: an upsert that names Dan is refused. **Fixture: an own `member` with `soft_delete`**, Dan's row there with `deleted_at` (identity deletes the row, and then this passes whatever the code does) | the membership's `softDelete` turned off there |
| Bob upserts by Cy's email: `OutOfScopeWriteError`, Cy's row unchanged | `conflictGuard` |
| A key with a role and no person that names Ann's workspace sees its members; one that names none, nobody. A superuser with no membership who names it sees its members and themselves, and may name themselves in a write | "names a workspace, whoever asks"; `or id = userId` |
| **Over HTTP on Nest and on Hono**, own `user` and `member` (the parity gate). **The script states each answer** (`paidBy` by value, `paidBy: null` with `paidById` there, 422 for the three ids): both targets share the code, so a comparison alone is green when both are wrong. `paidBy` by id and in a list; Dan's is null with `paidById` there; Cy's id, Dan's and an unknown one are the same 422, ids taken out | `exposedEntity`; `canDropRow` |
| Dan's purchase: another column changed and the whole row sent back, 200; moved to Cy, 422 | REF-2's "the row has it" |
| a sync's failed item says who and why: `MissingReferenceError` takes a `why` for its message, and its `detail`, which the 422 is made from, stays Postgres's words | the `why` |
| the first member of a new household is written; Bob adds Cy by id; an unknown id is a 422 | section 2's exception |
| `?include=paidBy` refused; no answer, 422, `/docs-json` or MCP description holds an email; filter, sort and search on `paidBy` and `email` refused | `email` put into the HTTP shape |
| **Hono with identity**: the same by REST, tRPC and MCP; the MCP description names `paidBy`; `addMember` for somebody in no workspace; `me` with none, and just after being removed; the member list unchanged | `addMember`'s `withAllTenants`; "and themselves" |
| attackers: Cy; Dan with an old session and a warm cache (at most the cache's 30 s, then 403); a superuser naming no workspace, who sees themselves | |
| sign-in twice for one email: one row | the branch for `systemActor(null)` |
| a job that names Cy: refused. A sync: Dan on a new row is one failed item, the run goes on | |
| the feed's rule holds no row the repository doesn't read, and `memberships` is among its tables. **Fixture: a live part of `user`, or a live link onto it** (`user` is `api: false` and has no feed of its own) | the `FOLLOWS` row |
| **Unit:** each refusal of section 7, by its message; no `link_not_user_tracked` for a link onto `user`; `membership.yaml` alone changed renders `purchase` again; `ACCESS.md`'s line | `hasUserAxis` counting the key |
| **Goldens:** no app without the key changes by a byte | |

## 10. Run first

2 was run by the critique, and holds (`"memberships"."user_id" = "d1"."id"`). 3 was answered by reading: on both targets a sign-in runs as `systemActor(undefined)`. 1 is REF-2's (`7daf37735`).

1. `POST /workspaces` in a generated app with identity and one `tenant_scoped` entity (section 4).
2. The `EXISTS` under Drizzle's alias for a hop. `childOwnerPredicate` has the same shape (another table's key against this row's `id`), so it should hold.
3. Which requester an app's own Nest sign-in runs as when it reads its `users`. The first-minute code calls `withAllTenants` there, which needs one, so there should be one.

## 11. Order

Section 4's mend, in REF-2. Then the schema, `validate-people.ts`, `scope.ts`, `scope-steps.ts`; `scope-filters.ts`, `base-repository.ts`, `feed-rule.ts`; the manifest and `entity-locals.js`; shapes, `describe.ts`, `encrypted.ts`; identity (`workspace-service.ts`,
`emit-composition.ts`, `user.yaml`); tests and goldens; ADR-044's note, `ID-1.md`, `CLAUDE.md`, the editor schema, the pages, the changelog.

## Decisions open to argument

| Decision | Alternative | What that costs |
|---|---|---|
| A person who names no workspace sees themselves, whatever their `scope` | A superuser sees everybody | One line. Whoever has that `scope` then reads every person in every workspace |
| The membership's own key isn't asked | Every add runs inside `withAllTenants` | An app's own `POST /members`, which is generated, could add nobody |
| No feed without a workspace | A feed of oneself (`"id" = $1`) | One more rule to hold to the reads |
| Links onto a person go when they leave | Leave the person out of a link's `ends` | The link shows an id whose name is null, as a row does, and `ends` gets an exception |
| Identity under another tenant column is an error | A long form naming the column | A second way to say who the tenant is |

**Settled by the lane's lead after the critique:** who is asked (section 1's table), `pattern: Integrated` refused, and that a sync's new row for somebody who left is one failed item in plain words, while a row that has them already keeps them.
