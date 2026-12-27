# PART-3 — delete the `relationship:` kind: a link is an entity

**Status:** built (2026-12-23), and brought onto the line of the same day (see "What the line had added"). **Follows:**
PART-1 (`docs/specs/PART-1.md`). **ADR:** ADR-048 §5–§6, build step 2.
**Closes:** #700, #771, #867, #942, #943, #944, #832.

## The problem

`relationships/*.yaml` is a second way to write an entity, with its own schema, prompt and templates. It copied the
entity pipeline's rules, and the copies drifted. One file, generated and pushed to Postgres (`person_company`, from
`person` to `organization`, with a required `status` enum defaulting to `active`, a unique decimal and an indexed date):

| Issue | What the kind does | Where |
|---|---|---|
| #700 | Two names for one table: the prompt writes `person_companies`, `project graph` says `person_companys` | `deriveTableName`, once in the schema and once in the prompt |
| #771, #942 | A `date` is `Date` in the DTO and reads back as the string `"2026-01-15"` | `date('valid_from')`, no `mode` |
| #867 | The output schema refuses its own row ("expected number, received string"); the create DTO refuses `'12.5'` and a JSON array | the prompt's `ZOD_TYPE_MAP` |
| #943 | `status` is nullable with no default: an insert that omits it stores `NULL` | `entity.ejs.t` skips the column chain for `choices:` |
| #944 | Two files with a `status` field don't compile: TS2308 in `schema.ts`, two exports named `statusEnum` | `enumName` in the prompt |
| #832 | `index: true` and `unique: true` emit nothing, with no error | the template never reads them |

The same run showed three more. The relation graph has no edge for the table, so no read reaches it from either end. A
typed link with `temporal:` left at its default refuses a second period for the same pair: the prompt tests the raw key,
so `valid_from` isn't in the unique index. And `entity validate` passes without reading the directory. (The shifted day
#942 feared doesn't happen at the pinned drizzle-orm. The column's type is just wrong.)

## The decision

Delete the kind. A link is an ordinary entity:

- **one side owns it:** a `part_of` that side and a `belongs_to` the other;
- **neither side does,** or both have a claim (P1 allows one owner), or both ends are one entity: two `belongs_to`.

`types:` is an enum field, and the pair is a `unique_indexes:` entry with `natural_key: true`. The bugs go because the
entity pipeline has one owner for each rule: `plural:` is required (#700); `src/targets/drizzle/postgres/columns.ts`
renders dates, enums, nullability and defaults (#771, #942, #943); `zodValueFor` reads the same facts (#867);
`enumTypeNames` carries the entity's name (#944); `src/derived/constraints/` renders `index:` and `unique:` (#832; its
junction half is already done, `index:` rendered and `unique:` refused by name).

All three forms were generated, typechecked and run on Postgres in two time zones. Values round-trip, a second period is
a new row, `upsertByNaturalKey` updates the first, one read from a person follows a self-link both ways, the owner's
`detailed` read carries its links, and deleting the owner deletes them.

### One entity bug goes first

`temporal:` becomes plain fields, and today it can't. `BEHAVIOR_MANAGED_FIELDS` (`entity-locals.js`) keeps `valid_from`,
`valid_to` and `is_active` out of every create and update DTO, for a `temporal_validity` behavior that doesn't exist in
`src/behaviors/`. So a link with a required `valid_from` can't be created over HTTP: the DTO drops it and Postgres
answers 23502. The three names leave the set. That is #958 for these names, and USER-1 took `created_by` and `updated_by`
out. What is left of it (a declared `created_at`, `updated_at` or `deleted_at` on an entity without the behavior) and the
`temporal_validity` string (#739, #831) stay with those issues.

**This changes the write contract of every entity that declares one of the three names,** link or not. The field then
follows the rule every other field has: `required: true` must be sent even when it has a `default:` (only a boolean's
default is applied by the DTO), and `nullable: false` with a `default:` may be omitted and the database fills it.

## The shape

**What goes**
- `src/cli/commands/relationship.ts`, `templates/relationship/`, `relationship-definition.schema.ts`, and
  `relationship-types.schema.ts`, which nothing imports.
- The readers: the loaders in `yaml-loader.ts` and `load-entities.ts`, `relationshipFileFailure`,
  `collectRelationships`, `invokeRelationshipNew`, `relationshipsDirFor` and every `relationshipsDir` option, the two
  pattern-stack refusals in `storage-only.ts`, `reservedNameMessage`'s `kind`, and `timezoneNotBoolean`, which only the
  prompt called.
- The graph: `relationshipDefinitions` (domain graph, analysis result, serialized graph), the `N:M` cardinality it alone
  produced, and `'relationship'` in `ProjectApiSurface.unmodelled`.
- The canvas node: `kind: 'relationship'` in `packages/graph-components`, `tools/studio` and
  `tools/schema-graph-viewer`, with what only it drew: `from` / `to` / `types` / `flags` on `GraphNodeData`, and the
  `DirectionIndicator`, `TypePill` and `TypeBadgeRow` components, their icons and colour. `junction` leaves
  `EDGE_KIND_ORDER`, since no line draws it, and keeps its style row, which colours the API tab's chips.

**What stays.** An entity's `relationships:` block, `src/schema/relationship-kinds.ts` and `POST /api/relationships`:
same word, different thing. `pattern: Junction`, until ADR-048 step 5. **`just test-smoke-relationship`, in
`test-all`**: it never generated this kind. It smokes the entity block (self-reference, both directions, the semantic
model, "a second run changes nothing"), and it takes the link fixtures below.

**The refusal.** One text, `RELATIONSHIP_KIND_REMOVED`, beside the entity schema:

> The `relationship:` kind is gone: a link is an entity. Write it under `entities/`, with a `part_of` the side that owns
> it and a `belongs_to` the other, or two `belongs_to` where neither does. `types:` is an enum field, `temporal:` and
> `sourced:` are fields you declare, and the pair is a `unique_indexes:` entry with `natural_key: true`. Say whose
> its rows are: write `tenant_scoped` and `user_tracking` as its ends have them. Before and after, and what the table needs first:
> `node_modules/@pattern-stack/codegen/consumer-skills/entities/links.md`.

- **A file under `<cwd>/relationships/`** is one of the definition-set checks (`definitionSetRejections`, through
  `src/cli/shared/removed-relationship-kind.ts`), so it is in CLI-2's one pre-flight: `entity validate`, `--dry-run` and the
  real run agree, `junction new` and `project surface` / `access` / `sync` / `settings` / `inspect` stop too, and an author sees it beside
  whatever else is wrong: the reason once, and every file under it. A command that reads no entity (`skills install`,
  `dev`) runs. `project settings` reads them since SYNC-2: a live feed brings settings of its own.
  **What shows a project that isn't whole shows the rest.** `project graph` prints its graph with an error per leftover, exit 1,
  and Studio names each file and what to write in the strip above its canvas, beside the files that didn't load. An author
  sees at once which link is missing from the picture; a page with nothing but the refusal would hide the model too.
  A file counts when its parsed root key is `relationship:`, however it is written, as the kind's own reader looked at it.
  One that doesn't parse is told by what the parser made of it, and by its text. One that can't be read, or a folder there
  that can't, stops the command with a sentence, and what is no file (a dangling link, a folder named like one) is passed over. Other YAML there is left alone.
- **A `relationship:` root key in an entity file.** `z.never({ error })` in `EntityDefinitionSchema`, as
  `entity.scopeable` is. `nonEntityDirs` drops `relationships/`: inside the entities root it is an ordinary folder.
- **Config.** Nothing to add. `relationships_dir:` was never a key, so it is refused like any unknown one: the error
  names the key and the file, and lists the valid keys. It doesn't repeat the text above, because no project can have it.

**Studio's form.** `many_to_many` stays: the request says what the author wants and the server picks the file
(STUDIO-0 §5). It now writes `entities/<from>_<to>.yaml` (or `options.through`), and the file it previews must
**generate**, not only parse:

- two `belongs_to`; a self-link is `<entity>_link`, keyed `from_<entity>_id` and `to_<entity>_id`;
- `behaviors: [timestamps]`, and `fields: {}` when nothing goes in it, because the schema requires the key;
- the natural key over both keys, and `type` when `types` is given. It always carries a `name:`, `<table>_pair_uniq`:
  the generator puts the tenant column first in the index by itself, and the derived name of those four columns passes
  63 bytes on ordinary entity names;
- **scoped as its ends are.** A link says which rows belong together, so whoever may list it learns about both ends.
  `tenant_scoped` when **either** end is scoped, read from the end's own scope (`whoseRows`, `src/derived/links.ts`,
  over `scopeOfEntity`), so a family child counts by its base and a part by its owner. The tenant column is written as a
  required `uuid`, unless it is one of the two keys (the tenant itself as an end). When the ends name two different
  columns, `from`'s wins. And `user_tracking` when either end's rows are one user's. (The form loads no app pattern, so
  one that implies `user_tracking` isn't seen here; the warning below catches it when generating.)
- **`with_user`, keyed `with_user_id`, for a user a personal row is linked to.** `user_tracking` stamps `user_id` with
  whoever makes the link. On that column the end could only ever name its maker: `POST {memoId, userId: bob}` by Ann stored
  Ann. The file says why in a comment.
- **`sync: api` under `frontend.sync.mode: electric`, unless both ends are live feeds** (`linkFeed`, the junction's rule).
  A new entity syncs there by default. Generation refuses one that syncs beside an end that doesn't, and one user's rows
  can't be a feed. In every other project the form writes nothing about sync.
- **`expose:` with the ways in both ends have,** when an end is hidden from one the project generates (TRPC-1); `api: false`
  when they have none in common. A link's reads carry its ends' references, so generation refuses a link that is open where
  an end is not. An `api: false` end closes nothing: every read leaves it out.

The definition's **name** must be free: an entity or junction that already has it is refused, wherever its file sits.
`temporal`, `sourced` and `name` leave the form's options. Making one side the owner is an edit in the YAML tab.
Generate runs only `entity new --all`.

**Studio's one hop stays.** The owner asked for it on 2026-11-15: crossing a link is one hop, and its far end is
reachable from either side. The selector read that off the node's kind; now it reads one derived fact. **An entity is a
link when its natural key is a pair:** it holds exactly two of its key-holding edges, its ends, and beside them only the
tenant column, `date`s and fields with `choices:` (`valid_from`, `type`), which tell two links of one pair apart
(`linkEndsOf`, `src/schema/links.ts`). A field with `choices:` is an enum column whatever its `type:` says. The key counts the tenant column a scoped index starts with, and the tenant's own `belongs_to`
is not an end when it is the third. A string, a number or a moment in the key makes the row a thing of its own that refers to
two others, as a message by its `external_id` or a folder by its `path`; and a custom-field value table is never a link.
`project graph --json` carries it as `linkEnds: [target, target]` on the entity. A
link is a card like any other now, so it can hold more than its ends: a walk **down** goes on from the link to what
depends on it, and its other keys (an `introducer`) are never crossed.

**A link against its ends** (`src/parser/validate-links.ts`), for one written by hand. It reads what `linkEndsOf` calls
a link and nothing else, in `entity validate` and `entity new` alike, last, over a set that passed every other check.

It **warns, and refuses nothing** but an end it can't read: what it finds an app may mean. `entity validate --strict` fails on it, as on any warning. `links.md` shows each warning word for word, with what to do.

- **A link between a user's own row and a user, on the column its own `user_tracking` fills** (above). Two ways out, and the
  warning names both: for another user, that end is `with_user_id`; for its maker (how far they have read their own mailbox),
  `user_id` leaves the natural key. A shared row and that same key is a bookmark, whose user is meant to be its maker: no word.
- **A link that isn't one user's when an end is,** naming the link, the ends and the line to write. When an end is a user on
  `user_id`, it names the two ways out at once, not on the next run.
- **An end whose own scope can't be read** (a tenant column that is no uuid, a pattern nothing registered) is an error on that
  end. It never generated; the check only has to say so in a sentence, and leave `project graph --json` its graph.

What a warning says to write passes the other rules: under a version nothing is one user's by itself, so `user_tracking` goes
on the version's owner.

**A link with no tenant onto a tenant's row is refused** (KEY-1, `src/parser/validate-references.ts`; a warning until then), once
for all its ends, by `entity validate`, a dry run and `entity new` in the same words. It says to write `tenant_scoped: true`, on
everything that shares its tenant when the link is a part (`tenantSayersOf`), or `cross_tenant: true` on each reference into a
tenant when every tenant is meant to see which rows belong together. A part of a tenant's row that has no tenant itself gets P5's
message alone. `link-tenant.test.ts` writes what each message says and validates again.

**A link that neither side owns, onto a row under a version, is refused** (`version_link`, `validateVersions`), as a junction is
and in the same words: it would neither freeze nor be copied. Two ways out: it is content of the version, then it is `part_of`
that row; it is said from outside (who reviews this question), then `natural_key` comes off the pair, and it is no link. A
link that is part of anything goes with its owner, and passes: an answer that is part of a submission and refers to a
question, a row of one version that refers to a row of another. (Versions are newer than `4a5dace23`: no
entity that generated there is refused.)

The warning about the maker was a refusal until the second review: it stopped a message keyed `[user_id, mailbox_id, external_id]`, which is no
link, and a read marker, which means what it says.

## What the line had added

The branch was built on `c21a5205` and merged with a line of thirteen branches, and the groups after it, that still had the
kind. Each reader of an entity they brought, and what a link written as an entity needs in it:

| Reader | The kind had | A link as an entity |
|---|---|---|
| The scope of every read (LINK-1, SCOPE-1, USER-1) | — | its own row in `SCOPES` and `inScope`, by what its YAML declares, and its owner's when it is a part |
| Who must have a requester (WAYS-1) | not listed | listed when it is scoped |
| Live feeds and what they publish (SYNC-0, 1, 2, 4) | no feed | a feed as any entity: its own `sync:`. An owned link's rule follows its owner |
| Permissions (ACCESS-1, 2a) | — | its own four; an owned link's are its owner's |
| Ways in (TRPC-1, MCP-1): REST, tRPC, MCP, `expose:` | reads over REST only | every way in the project generates; hidden where an end is |
| `indexes:`, `checks:`, `min` / `max`, uniques per tenant (DDL-1, IDENT-1) | ignored | rendered |
| Hard deletes that reach a family child (`CASCADES`, FAM-1) | not followed | an owned link's key is a step, as any part's is |
| Ladders (LADDER-1) | nothing | nothing: its tables name no link |

The groups after that (the sign-in every generated route needs, one person's feeds, writes and events in the service, typed
custom fields, the API document's groups) reached the old kind in four places. A link has each as any entity has:

| Rule | It stood in the kind's | A link as an entity |
|---|---|---|
| Every generated route needs somebody signed in | controller template | the entity controller's guard, and Hono's routes |
| An older generated controller with no guard stops the run | a branch of `open-controller-check.ts`, which sent to `relationship new` | nothing writes that file again once the link has a `plural:` or a `context:` of its own, or no routes. The check goes by the file's place, for every entity |
| A service has no write nobody generated | service template | `generate: { writes: false }`, as any entity |
| Codegen's own uncommitted files don't stop the git check | `relationship new` | `entity new` |
| A table no feed reads leaves Electric's publication | `relationshipTables` | the entity's own table, by its `table:` |

`src/__tests__/docs/links-page.test.ts` holds each of these on the files `links.md` shows. The line's own code for the kind
went with it: the scoped-client check in `relationship new`, the directory passed to `loadProjectSurface`, and the tests'
copies of both. A junction is scoped and fed through its ends (`ends`, `linkFeed`); an entity is not, so its author says it
once, and `links.md` tells them how.

## What else follows

| What | Today | After |
|---|---|---|
| Module folder | flat, whatever the ends' `context:` | the link's own `context:`; for a part, its owner's (P4) |
| Tenant | no column, so its rows aren't scoped | `tenant_scoped: true`, as any entity; the key to each end is held to the link's tenant (KEY-1) |
| Pattern-stack wiring | refused | works; the pattern-stack smoke compiles and runs a self-link |
| `inverse`, `bidirectional`, `directed` | validated, read by nothing | gone: the keys' names say it (`from_person`, `to_person`), and a `has_many` on the end reads each way |

## Fixtures

The six files in `test/fixtures/relationships/` were only ever parsed, by unit tests. They hold three shapes, so three
entities replace them, in `test/smoke/fixtures/crm/`, which `test-smoke-relationship` generates and typechecks.

| Was | Becomes |
|---|---|
| `person_opportunity_role` | `opportunity_contact`, owned: `part_of` opportunity, `belongs_to` contact |
| `person_organization` | `employment`, both ends with a claim: contact and account, `valid_from` required and in the key, `valid_to`, `source`, `confidence` |
| `person_person`, `organization_hierarchy` | `contact_link`, a self-link: `from_contact`, `to_contact`, plus `introducer` and `account`, and the `date`, `decimal` and `string_array` fields |
| (new) | `person_organization`, between a tenant's row and one user's own: word for word the file `links.md` moves a `relationship:` file to |
| `engagement_opportunity`, `engagement_participant` | nothing: `opportunity_contact`'s shape, onto an entity no fixture set has |
| the capability smoke's `crew_assignment` | an entity of that name in the same set, under the same import assertions |

`employment` and `contact_link` both declare `status` (`nullable: false, default: active`). They and
`person_organization`, with its two ends, are copied to `test/scaffold/entities/` for Postgres;
`inheritance-fixtures-agree.test.ts` holds each pair equal, as it does the inheritance family's. The pattern-stack
smoke's own set gains `tag_link`, a self-link.

## Tests

| Test | Holds | Today |
|---|---|---|
| `cli/removed-relationship-kind.test.ts` | `entity new`, `junction new`, `entity validate`, `project graph`, `surface`, `access`, `sync`, `settings` and `inspect` each exit 1, name two leftover files (one nested, one unparseable) and write nothing; the graph still has the rest; it is said once, beside another fault; a YAML there without the key stops none of them | they generate, or pass |
| same file | the same for a quoted key, a flow mapping (whole, or a brace short), an indented root, a second document and a byte order mark; what is no file is passed over, and a file or a folder that can't be read is a sentence, not a stack | passed over, or a stack |
| `parser/validate-links.test.ts`, `cli/link-warnings.test.ts` | the two warnings, on a link and on nothing else, from `entity validate` and `entity new`; the refusal of an unscoped link, once and in the same words from both and from a dry run, and that either thing it says to write generates; a message, a folder and a part of a mailbox generate without a word, a read marker and a shared memo with a warning, which `--strict` fails on; an end whose scope can't be read is one error in a sentence, and the graph still loads | nothing said |
| `cli/entity-validate-verdict.test.ts` | one verdict from `validate`, `--dry-run` and the real run, in text and in JSON: a leftover, one that doesn't parse beside a broken entity, and an end whose tenant column is no uuid are refused; a link on the maker's column is one warning that `--strict` alone fails on | CLI-2's own table |
| `studio/cli-answer.test.ts` | a leftover is in the strip, with what to write | the page stopped |
| `cli/removed-relationship-kind.test.ts` | the root key in `entities/` is refused with the text | `Unrecognized key` |
| `cli/open-controller-check.test.ts` | an old `relationship:` controller with no guard: written over when the link's files go to the same place, and a stop that names it when they go elsewhere (`context:`, another `plural:`, `api: false`) | only the first |
| `cli/generated-routes-sign-in.test.ts` | a link's controller carries the guard, and answers 401 to nobody | the kind's template carried it |
| `cli/link-beside-custom-fields.test.ts` | an owned link and one nobody owns, beside an entity with `custom_fields:`, generate and compile; a definition's option is no link | not covered |
| `backend/declared-validity-fields.test.ts` | the create and update DTOs carry a declared `valid_from`, `valid_to`, `is_active`; `required: true` with a `default:` must be sent, `nullable: false` with one may be omitted | dropped |
| `studio/link-form.test.ts` | the file the form previews **generates** (`entity new --all`, exit 0): plain, a tenant-scoped pair with `types`, a self-link on a long name; the link is scoped for a scoped `from`, a scoped `to` and a family child; it is one user's when either end is, through a base and an owner too; it says `sync: api` beside an end that isn't live, and `expose:` beside one hidden from a way in, and those sets generate; a name an entity or junction holds is refused | writes `relationships/…`; before the merge's fix, a link to a user's rows was everyone's, and one beside a `sync: api` end or an `expose:` one didn't generate |
| `docs/links-page.test.ts` | the files `links.md` shows, generated together: scope, requester list, indexes, feeds, permissions, tRPC, MCP, bodies, `linkEnds`; the refusal and the warnings it shows are the generator's own, word for word; an `order:` on one end's finder is lost, as it says; and `person_organization` is the copy the smoke and the scaffold have | no such page |
| `schema/link-ends.test.ts` | which entities are links, and their two ends; `project graph --json` carries them | no such fact |
| `tools/studio` `selector.test.ts` | crossing a link entity is one hop, either way; a third key isn't crossed; a walk down reaches what depends on the link | the far end is unreachable for an entity |
| `crm-usage/links.type-test.ts` (smoke) | each link's output DTO is its row; `CreateEmploymentDto` has `validFrom: Date`; both `status` enums come from the schema barrel; the owner's `with` reaches the link and its far end | no `validFrom` |
| `test/scaffold/tests/links.test.ts` LK-1 | an omitted `status` is stored as `active`, through the repository and through SQL (#943) | `NULL` in the old kind |
| LK-2 | with `process.env.TZ` set to `America/New_York` for the block (restored after, and `getTimezoneOffset()` asserted non-zero first), the date and decimal the create DTO parsed are what the row reads back, the stored day is the day sent, and the output schema accepts the row (#771, #867, #942) | 23502 on `valid_from` |
| LK-3 | a second period is a new row; `upsertByNaturalKey` updates the first | refused in the old kind |
| LK-4 | one read from a contact follows its links both ways; a hard delete of a linked contact is refused (23503) | no edge in the old kind |
| LK-5 | a link between a tenant's row and a user's is stamped with both and read by that user in that tenant alone: by id, list, count, a finder and a read by hand; with nobody asking it refuses | no scope to declare |
| LK-6 | `is_active` is stored as sent, `true` when it isn't sent, and changes with an update | not in the DTO |
| LK-7 | a link outlives a soft-deleted end, which reads back `null` | no edge |
| LK-8 | the pair is unique per tenant and the other end has its index, read back from `pg_indexes` | one index, with no tenant in it |
| LK-9 | the page's own SQL, over the old kind's table with an ended link, one that ended before its planned end, a planned end, two undated rows of one pair and a link between two tenants: its queries find the last three, a clash leaves the table as it was, the old unique index is gone after it, and the generated table takes every row | not on the page |
| LK-10 | the page's lines for a memo shared with a user: the user it was shared with is on `with_user_id`, and its owner on `user_id` | the owner was written over the user |
| LK-11 | an end its reader may not see reads back `null`, by the repository and by hand, and the link is its maker's alone | no edge |
| `cli/hono-routes-sign-in.test.ts`, `cli/search-columns.test.ts`, `derived/answers.test.ts` | on a link as on any entity: a stranger is a 401 over REST, tRPC and MCP; a column no answer holds is in none, and is refused as a sort, a filter and a search; an open `_encrypted` column stops the run | entities only |
| `derived/sync/feeds.test.ts`, `derived/service-writes.test.ts` | a link that is one user's own is refused as a feed; with `writes: false` its service has no write | entities only |
| `fixtures-pattern-stack-usage/crud-check.ts` | a self-link is created, upserted on its key and read from both ends under pattern-stack wiring | refused |
| `run-studio-e2e.ts`, steps 8–12 | the form's link is an entity in the graph (4 entities, 6 edges) and in the surface with its two key finders | one `N:M` edge, unmodelled |

LK-1, LK-3 and LK-4 hold the claim that the entity replaces the kind, so "today" is what the kind did. #700 and #832
need no test: `plural:` is a required key, and `field-unique.test.ts` holds `unique:`. The deleted pipeline's own tests
go with it, as do its cases inside shared tests.

LAYER-1 (ADR-049) deleted the services' relation accessors, so the e2e names only the link's repository finders and
relations. The relationship smoke's exact `SCOPES` assertion grows by the six new tables.

**Checks:** typecheck, `test-unit`, `test-baseline`, `test-junction` (its snapshots print a comment naming the deleted
template), `test-sqlite`, `test-smoke`, `test-smoke-relationship`, `test-smoke-capability`, `test-smoke-pattern-stack`,
`test-studio`, `test-integration`. Then `git grep` over `src templates runtime test tools packages consumer-skills` finds
none of the deleted names.

## Docs in the same change

- **New `consumer-skills/entities/links.md`:** the three forms, one with no fields of its own (`fields: {}`); one file
  before and after; a table from each old key to its replacement, `source`'s five values included; what a link declares to
  be scoped, indexed, permitted and fed; `name:` on the unique entry when the derived one passes 63 bytes
  (`person_organizations` with its four columns is 67); the SQL that prepares an existing table; and the database and API
  changes below. `entities/SKILL.md` routes to it. No page taught the kind; the lines that name it in
  `codegen/SKILL.md` and `modelling/SKILL.md` change, and the junction section says when to use one: both parents write
  the link (`attach…`), until step 5.
- `CLAUDE.md`, the repo's codegen skill, STUDIO-0 (its selector section too), REL-1's note on this kind,
  `docs/relationship-pattern-audit.md` (a dated note), `CHANGELOG.md`, and the regenerated entity JSON schema.

## What an upgrading app sees

- **The commands that generate from its entities or check them stop** until each `relationships/*.yaml` is rewritten and deleted. No alias, no converter.
- **The table can stay, and its columns keep their names and types,** once its rows are prepared. One file was generated
  both ways, and the entity was pushed over the old table: for an unscoped pair, and with rows in it for a tenant's and a
  user's. **Unprepared, `drizzle-kit push` stops half way:** it had dropped the old unique index and then met a column it
  couldn't make `NOT NULL`. Prepared by the SQL in `links.md`, it asks nothing, applies, and finds no change the second
  time. These are all the differences:

| In the database | Before you push |
|---|---|
| The tenant column, `NOT NULL`, when an end is scoped | add it, and fill it from that end |
| `user_id`, `NOT NULL`, when an end's rows are one user's | add it, and fill it from that end. Where the other end is a user, the old `user_id` is that end's: rename it to `with_user_id` first |
| `valid_from` is `NOT NULL` when it is in the natural key (R11) | backfill its NULLs. Two undated rows of one pair may become one |
| `is_current` goes (below) | set `valid_to` on an ended row that has none, or one still to come (it ended early), or it reads as current. A current row that has one, a planned end, reads as ended: read `valid_to IS NULL OR valid_to > now()` |
| The unique index holds the tenant, and `valid_from` if you add it (with `temporal:` or `types:` left out, the old one didn't) | drop the old one, or the push asks whether it was renamed. A wider key can't find a duplicate |
| A `choices:` field gets the `NOT NULL` and `DEFAULT` it declared | backfill its NULLs |
| A `foreign_key:` field, now a `belongs_to`, gets a real constraint, and is `NOT NULL` unless it says `nullable: true`. The old column was nullable, `required: true` or not | find and fix orphans, and backfill its NULLs |
| `min:` and `max:` build a CHECK; the kind read neither | fix rows outside it |
| The enum types are named after the entity | keep its `name:` |
| With `tables.prefix`, the entity's table has it and the kind's didn't | write `table:` with the old name |
| `unique: true` and `index: true` build their indexes | find duplicates |
| An owned link's owner key is `ON DELETE CASCADE` and indexed; it was `RESTRICT` unless you wrote otherwise | decide that deleting the owner should delete its links |
| Each end's key holds the tenant too, onto a unique on `(id, tenant_id)` that the end's table gains (KEY-1) | give up a link between two tenants' rows, and fill the ends' empty tenants |
| `confidence` is `numeric`, not `numeric(3,2)`, with a CHECK from 0 to 1, the range the kind's create DTO had | fix rows outside it |

  `is_current` can stay as a boolean; better, drop it and read `valid_to IS NULL`.
- **An old file's `queries:` entry by one end's key loses its `order:`.** Every `belongs_to` has a finder of that name, with no
  order, and it wins. That holds for any entity and is older than this change; `links.md` gives the repository's
  `list({ where, sort })` instead.
- **Its API changes, reads included.**

| | The kind | An entity |
|---|---|---|
| `GET /<links>` | a bare array | a page: `items`, `total`, `page`, … |
| `GET /<links>/:id`, unknown id | `200` with `null` | `404` |
| `GET /<links>/:id` | the row | the row and each end's `reference` |
| A date | `"2026-01-15"` | `"2026-01-15T00:00:00.000Z"`, a `Date` in code |
| Writes | none generated | `POST`, `PATCH`, `DELETE`; `generate: { writes: false }` turns them off, and does not bring the old reads back |

- **A scoped link's reads need a requester, and it has permissions to grant** (its own, or its owner's).
- **Exported names change:** the table is its `plural:` as written (`personLinks` is `person_links`), and an enum
  carries the entity's name (`strengthEnum` is `personPersonStrengthEnum`).
- **Any entity that declares `valid_from`, `valid_to` or `is_active`** now has it in its create and update DTOs, so a
  required one must be sent (see "One entity bug goes first").
- `project graph --json`, `GET /api/graph` and the package's exports lose what named the kind.
  `tools/schema-graph-viewer` loses the stored graph it opened with (`public/graph.json`, a model with the kind in it)
  and opens its built-in demo.

## Not in this change

- The `Link` capability with its shared columns, and deleting `pattern: Junction` (ADR-048 step 5).
- The rest of #958, and #739 and #831.
- A row that follows an end it doesn't belong to, for its soft delete (`visibility:`, SYNC-4 "Left").
- `entity validate` finding an over-long index name, as `entity new` does (#925).
- An `order:` on a `queries:` entry that a `belongs_to`'s own finder replaces: carried onto that finder, or refused.
