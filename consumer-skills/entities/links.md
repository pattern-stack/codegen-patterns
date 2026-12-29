<!-- managed by @pattern-stack/codegen — re-run `codegen skills install` to refresh. Edit the package source, not this vendored copy. -->

# Links: two entities, many to many

A link is an ordinary entity: its own YAML under `entities/`, its own `id`, table, fields, tenancy and reads. There is
no separate kind of file for one. (`relationships/*.yaml` was one; "Moving a `relationship:` file" below replaces it.)

What you choose is who owns it.

| Who owns the link | Write |
|---|---|
| One side: you manage it from there, and it goes when that side goes | `part_of` that side, `belongs_to` the other |
| Neither side, or both have a claim (a thing has one owner) | two `belongs_to` |
| Both ends are the same entity | two `belongs_to`, named by direction |

In every form the pair is the natural key, so the database holds each pair once and `upsertByNaturalKey` exists.

## One side owns it

```yaml
# entities/opportunity_contact.yaml — managed from the opportunity
entity: { name: opportunity_contact, plural: opportunity_contacts }
behaviors: [timestamps]
fields:
  role: { type: enum, choices: [champion, decision_maker, blocker], required: true }
relationships:
  opportunity: { type: part_of, target: opportunity, foreign_key: opportunity_id, inverse: contacts }
  contact: { type: belongs_to, target: contact, foreign_key: contact_id }
unique_indexes:
  - { fields: [opportunity_id, contact_id], natural_key: true }
```

`opportunityRepo.findById(id, OpportunityShapes.detailed)` returns the opportunity with its links in full and each
link's contact as its `reference` (not when the link is `insert_only`: ask for those with `with`). Deleting the opportunity
deletes them. From the contact's side, declare a `has_many`
on `contact` and ask for it with `with`.

## Neither side owns it

```yaml
# entities/employment.yaml — a contact at an account, over time
entity: { name: employment, plural: employments }
behaviors: [timestamps]
fields:
  type: { type: enum, choices: [employed_by, advises], required: true }
  valid_from: { type: date, required: true }
  valid_to: { type: date, nullable: true }        # NULL: it is still so
relationships:
  contact: { type: belongs_to, target: contact, foreign_key: contact_id }
  account: { type: belongs_to, target: account, foreign_key: account_id }
unique_indexes:
  - { fields: [contact_id, account_id, type, valid_from], natural_key: true }
```

With `valid_from` in the key, the same pair can be linked again later. Every column of a natural
key is NOT NULL, unless its entry says `nulls_not_distinct: true`.

## One entity to itself

```yaml
# entities/contact_link.yaml
entity: { name: contact_link, plural: contact_links }
fields:
  type: { type: enum, choices: [reports_to, introduced], required: true }
relationships:
  from_contact: { type: belongs_to, target: contact, foreign_key: from_contact_id }
  to_contact: { type: belongs_to, target: contact, foreign_key: to_contact_id }
unique_indexes:
  - { fields: [from_contact_id, to_contact_id, type], natural_key: true }
```

```yaml
# entities/contact.yaml — reads each way
relationships:
  links_from: { type: has_many, target: contact_link, foreign_key: from_contact_id }
  links_to: { type: has_many, target: contact_link, foreign_key: to_contact_id }
```

A direction is a name, not a setting: "Ada reports to Grace" is one row, `from` Ada `to` Grace, and `linksTo` on Grace
reads it from her side. For a type with no direction ("knows"), read both and store the pair once.

## Things to know

- **`fields:` is required.** A link with nothing of its own writes `fields: {}`.
- **Scope it as its ends are.** A link says which rows belong together, so whoever can list it learns about both ends.
  An owned link follows its owner: it is hidden while the owner is deleted or not the reader's to see, and it must be
  `tenant_scoped` exactly when the owner is. What its owner doesn't give it, a link declares:
  - `tenant_scoped: true` when either end is. That adds the tenant column; leave the column out of the natural key, where
    it is put first by itself.
  - `behaviors: [user_tracking]` when either end's rows are one user's: the link is then the user's who made it.
    **If the other end is a user, key it `with_user_id`** (relationship `with_user`), not `user_id`: `user_tracking` fills
    `user_id` with whoever makes the link, so a request couldn't say whom a memo is shared with.

  The generator refuses a link that leaves out the first, and warns of the second (below).
- **An end that is soft-deleted** hides an owned link when it is the owner. Any other link is still read, and that end reads
  back `null`.
- **An end that is a person** (`seen_through:`) doesn't hide the link: the end reads back `null` once they have left, unless the link is `part_of` them. A
  `pattern: Junction` with a person as an end goes with them, and comes back if they do.
- **Versions.** A link that neither side owns can't be onto a version, or onto a row under one (`version_of`): it would neither
  freeze with it nor be copied into a new draft. If it is content of the version, make it `part_of` that row. If it is said from
  outside, such as who reviews a question, leave `natural_key` off the pair. A link that is part of something else, such as an
  answer that is part of a submission, goes with that, and may refer to such a row.
- **Two tenants.** The database holds both ends to the link's tenant, whoever writes it: an end in another tenant is a 422, as
  an id that names no row is. There is nothing to check by hand.
- **Indexes.** Both ends are indexed, unasked: an end the natural key starts with by the natural key's own index, any other
  by one on its key. So reading from either end needs no `indexes:`.
- **Permissions.** An owned link has none of its own: reading it checks its owner's `read`, and any write its owner's
  `update`. Any other link has its own (`employment.read`, `employment.create`, …): grant them to your roles.
- **Live feeds.** A link syncs as any entity does. With a frontend, both its ends have to sync too: when one is
  `sync: api`, or the link is one user's, write `sync: api` on the link.
- **Ways in.** A link's reads carry its ends' references. So when an end is hidden from a way in (`expose: [rest]`), write
  the same `expose:` on the link, unless you mean to show the end there; generation stops until one of them changes.
- **A long name.** The unique index is named after its columns, and Postgres keeps 63 bytes. When `entity new` says the
  name is too long, give the entry a short one: `name: person_organizations_pair_uniq`.
- **`generate: { writes: false }`** if nothing should create links over HTTP.
- **Not a junction.** `pattern: Junction` (`junctions/*.yaml`) still exists and is going away. Use it only where you
  need what it alone gives today: `attach…` / `detach…` and list methods on both parents' services. It has no `id` and
  no `context:`. **It has no tenant column either, so the database takes one between two tenants' rows:** only its repository
  refuses that, and SQL by hand doesn't go through it.

## What the generator says of a link

`entity validate` and `entity new` check a link against its two ends. One thing they refuse, and two are a **warning. It stops
nothing**, unless you run `entity validate --strict`, which fails on every warning. Here they are as they are printed.

**Refused: a link that every tenant can read.**

> 'company_topic' links 'company', whose rows are a tenant's, and its own rows are not: every tenant that can list it sees
> which rows belong together. Write 'tenant_scoped: true' on 'company_topic'. If every tenant is meant to see that, write
> 'cross_tenant: true' on its relationship 'company' instead.

Write the first line. A link that is part of something shares its owner's tenant, so the message names the owner too. Rows you
already have need their tenant before you push: fill it from that end, as "The table can stay" below does.

With `cross_tenant: true` nothing holds that end to any tenant. A reader still gets `null` for an end that isn't theirs, but its
id is in the link. Whose row it is is still asked: only somebody who can read a private end may link it.

**A link that can only name its maker.**

> 'memo_user' links 'memo', a row of one user's own, to 'user' by 'user_id', which its 'user_tracking' fills with whoever
> makes the link: a request can't name another 'user'. If it is for another 'user', give that end a key of its own:
> relationship 'with_user' with 'foreign_key: with_user_id', and 'with_user_id' in the natural key. If it is its maker's own,
> take 'user_id' out of the natural key.

Ask whom the link is for:

- **Another user**, as when Ann shares a memo with Bob. Key that end `with_user_id`: Bob is on it, and `user_id` says that
  Ann made the link.

  ```yaml
  relationships:
    memo: { type: belongs_to, target: memo, foreign_key: memo_id }
    with_user: { type: belongs_to, target: user, foreign_key: with_user_id }
  unique_indexes:
    - { fields: [memo_id, with_user_id], natural_key: true }
  ```

- **Its maker**, as with how far Ann has read a thread. Leave `user_id` out of the key: `user_tracking` makes the pair one
  per person by itself.

**A link that every user can read.**

> 'memo_topic' links 'memo', whose rows are each one user's, and its own rows are not: every user that can list it sees which
> rows belong together. Write 'behaviors: [user_tracking]' on 'memo_topic'.

Write that line, and fill `user_id` from that end where there are rows. When the other end is a user on `user_id`, the
warning goes on with the two ways out above, because `user_tracking` is about to fill that column.

Leave a warning as it is when you mean it: when any user may know which rows belong together.

**What counts as a link here** is an entity whose natural key holds exactly two references, and beside them only the tenant
column, `date`s and fields with `choices:`. With a string or a number in its key (a `message` by its `external_id`, a `folder` by its
`path`) it is a thing of its own, and gets no such warning. Neither does a link keyed by three references, or one whose unique
isn't marked `natural_key: true`, or one with a `user_id` in its key that no `belongs_to` of its own is on: check yourself
whether it is one user's. A tenant's row it refers to is refused all the same, in the words for any reference.

## Moving a `relationship:` file

Every command that generates from your entities or checks them stops while `relationships/` still holds one, naming the file.
Rewrite it as an entity and delete it. Delete the module folder it generated too, when the entity's `plural:` or `context:` puts its files
in another one: nothing writes there any more, and `entity new` stops on a controller there that answers without a sign-in.

```yaml
# relationships/person_organization.yaml — before
relationship:
  name: person_organization
  table: person_organizations
  from: person
  to: organization
  types: [employed_by, advises]
fields:
  title: { type: string }
  is_active: { type: boolean, default: true }
queries:
  - by: [person_id]
```

```yaml
# entities/person_organization.yaml — after
entity: { name: person_organization, plural: person_organizations }
tenant_scoped: true                        # when either end is
behaviors: [timestamps, user_tracking]     # user_tracking when either end's rows are one user's
fields:
  type: { type: enum, choices: [employed_by, advises], required: true }
  valid_from: { type: date, required: true }
  valid_to: { type: date, nullable: true }
  source: { type: enum, choices: [manual, system, import, integration, ai], nullable: true }
  confidence: { type: decimal, min: 0, max: 1, nullable: true }
  title: { type: string }
  is_active: { type: boolean, nullable: false, default: true }
relationships:
  person: { type: belongs_to, target: person, foreign_key: person_id }
  organization: { type: belongs_to, target: organization, foreign_key: organization_id }
unique_indexes:
  - { fields: [person_id, organization_id, type, valid_from], natural_key: true, name: person_organizations_unique_idx }
indexes:
  - { fields: [organization_id] }          # for reading from the other end
```

The finder on `person_id` needs no `queries:` entry: every `belongs_to` generates one. Write an entry only to give it an `order:` (below).

| The old key | Write |
|---|---|
| `name:` | the same `name:` in the `entity:` block. The entity's classes, files and permissions are named after it |
| `table:` | `plural:`, and `table:` in the `entity:` block when the SQL name differs from it. With `tables.prefix` set it always does, because the old kind ignored the prefix: write `table: person_organizations`, or the push starts an empty table beside yours |
| `from:` / `to:` | two relationships; for a self-link, `from_<entity>` and `to_<entity>`. For a user linked to a row of one user's own, `with_user` on `with_user_id`: rename the old `user_id` first (below) |
| `types:` | a required enum field, `type`, with the names as its `choices:` (of a map, its keys) |
| `inverse:` / `bidirectional:` / `directed:` | nothing: they were checked and never used. The keys' names say the direction |
| `temporal: true` (the default) | `valid_from`, `valid_to`; read `valid_to IS NULL` instead of the stored `is_current`, once every ended row has a `valid_to` (below). If a link can end on a day still to come, read `valid_to IS NULL OR valid_to > now()`. A finder on `is_current` needs the column: then declare it, `{ type: boolean, default: true }`, and don't drop it below |
| `sourced: true` (the default) | `source`, an enum of `manual`, `system`, `import`, `integration`, `ai`, and `confidence`, a decimal from 0 to 1 |
| `unique_on:` | the `fields:` of the natural key. With a string, a number or a moment among them, the entity is no link to the generator, and gets no warning about whose it is: check that yourself |
| `queries:` | the same. One by a single end's key (`by: [person_id]`) is the end's own finder, which takes the entry's `order:`, with `id` settling ties, and a `limit` |
| `on_delete_from:` / `on_delete_to:` | `part_of` for the side that owns it, else `on_delete:` on the `belongs_to`. Not `set_null`: a link's key can't be empty, so in the old kind such a delete failed |
| a field with no `type:` | `type: string`, which is what it was |
| a field with `foreign_key:` | a `belongs_to` with that `foreign_key:`, and `nullable: true` unless the field was `required: true`: a `belongs_to` is required by default |
| (always on) | `behaviors: [timestamps]` |
| (never there) | `tenant_scoped` and `user_tracking`, as the ends are |

### The table can stay

With the same names, the entity takes over the old table. **Prepare the rows first.** An unprepared `drizzle-kit push`
drops the old unique index, then stops on the first column it can't make `NOT NULL`, and leaves the table with no unique
index at all. For the file above, first look for rows only you can decide about:

```sql
-- Links between two tenants' rows. A link has one tenant; its other end would read null.
SELECT l.id, p.tenant_id, o.tenant_id AS other_tenant_id FROM person_organizations l
  JOIN persons p ON p.id = l.person_id JOIN organizations o ON o.id = l.organization_id
  WHERE p.tenant_id IS DISTINCT FROM o.tenant_id;
-- Rows that become one link when the undated ones get a day: date them yourself, or delete the spare.
SELECT person_id, organization_id, type, coalesce(valid_from, created_at::date) AS day, array_agg(id) AS ids
  FROM person_organizations GROUP BY 1, 2, 3, 4 HAVING count(*) > 1;
-- Current links with a `valid_to` already. Without `is_current`, reading `valid_to IS NULL` takes them for ended.
SELECT id, valid_from, valid_to FROM person_organizations WHERE is_current IS NOT FALSE AND valid_to IS NOT NULL;
```

A row of the third is a planned end or a stale one. If the day is still to come, keep it, and have your app read
`valid_to IS NULL OR valid_to > now()`. If the link goes on past that day, clear its `valid_to`. If it did end, it is right as it is.

When the first two come back empty and you have been through the third, change the table in one transaction, so a mistake
leaves it as it was:

```sql
BEGIN;
ALTER TABLE person_organizations ADD COLUMN tenant_id uuid, ADD COLUMN user_id uuid;
UPDATE person_organizations l SET tenant_id = p.tenant_id, user_id = p.user_id FROM persons p WHERE p.id = l.person_id;
UPDATE person_organizations SET valid_from = created_at::date WHERE valid_from IS NULL;  -- or the day you know it began
UPDATE person_organizations SET valid_to = updated_at::date WHERE is_current = false AND (valid_to IS NULL OR valid_to > now());
UPDATE person_organizations SET is_active = true WHERE is_active IS NULL;
ALTER TABLE person_organizations DROP COLUMN is_current;
DROP INDEX person_organizations_unique_idx;
COMMIT;
```

`updated_at` is only the best guess the old table has for when a link ended: a later edit of the row moved it. Where you
know the day, set `valid_to` to it first. Without either, an ended link would read as a current one.

**When one end is a user and the other end's rows are one user's** (a `memo_user`), the old `user_id` says whom the link is
for, and the new `user_id` whose it is. Rename the old one before you add the new one. In place of the first two lines after
`BEGIN` (with the tenant beside the user, when the memo has one):

```sql
ALTER TABLE memo_users RENAME COLUMN user_id TO with_user_id;  -- whom it is for
ALTER TABLE memo_users ADD COLUMN user_id uuid;                -- whose it is
UPDATE memo_users l SET user_id = m.user_id FROM memos m WHERE m.id = l.memo_id;
```

Without the rename the second line stops ("already exists"). Never drop that line to get past it: the `UPDATE` would then
write each memo's owner over the user it was shared with.

Then push. With nothing left to drop, drizzle-kit has no renames to ask about. What changes:

| In the database | Before you push |
|---|---|
| The tenant column, `NOT NULL`, when an end is scoped | add it and fill it from that end |
| `user_id`, `NOT NULL`, when an end is one user's | add it and fill it from that end. If the old table has a `user_id`, because the other end is a user, rename that one to `with_user_id` first |
| `valid_from` becomes `NOT NULL` when it is in the natural key | fill its NULLs, or write `nulls_not_distinct: true` on the entry |
| `is_current` goes, and `valid_to` alone says a link has ended | set `valid_to` on the ended rows without one, or with one still to come, and decide about the current rows that have one |
| A field you declare `required: true` or `nullable: false` becomes `NOT NULL`; the old kind left an enum field nullable, with no `DEFAULT` | fill its NULLs |
| The unique index gains the tenant column, `valid_from` if you add it (with `temporal:` or `types:` left out, the old one didn't hold it), and `user_id`, last, when the link is one user's | drop the old one |
| A field with `foreign_key:` gets a real constraint, and is `NOT NULL` unless you write `nullable: true`; the old column was nullable even when the field was `required: true` | fix rows that point at nothing, and fill its NULLs |
| A field with `min:` or `max:` gets a CHECK, which the old kind left out | fix rows outside it |
| `unique: true` and `index: true` build their indexes, which the old kind left out | fix duplicates |
| An owned link's owner key is indexed and `ON DELETE CASCADE` | decide that deleting the owner deletes its links |
| Each end's key holds the tenant too, onto a unique on `(id, tenant_id)` that the end's table gains | give a link between two tenants' rows up (the first query above), and fill the ends' empty tenants |
| `confidence` is `numeric`, no longer `numeric(3,2)`, with a CHECK for its range | fix rows outside 0 to 1 |

### Its API changes

`GET /<links>` returns a page (`items`, `total`, …), not a bare array; an unknown id is a 404, not `null`; find-by-id adds
each end's `reference`; a `date` is its text (`"2026-01-15"`), a `datetime` a `Date`. It also gains `POST`, `PATCH` and
`DELETE`; `generate: { writes: false }` turns those off and does not bring the old reads back. A scoped link's reads need a
requester, and it has permissions to grant (above). In code, the table's export is its `plural:` as written
(`person_organizations`, not `personOrganizations`), and no enum is exported: a list of choices is read from its column
(`person_organizations.status.enumValues`, not `statusEnum.enumValues`).
