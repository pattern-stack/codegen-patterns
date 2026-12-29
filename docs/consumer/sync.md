# Streaming rows to the browser

An entity's rows reach the browser in one of two ways. Either a screen asks for them over HTTP, or
[Electric](https://electric-sql.com) follows the table in Postgres and streams each change as it happens. A streamed
entity is called a **feed**.

This page is about what syncs and what the database needs for it. How a browser opens a feed, through your app and never
from Electric itself, is [Live feeds through your app](sync-gateway.md).

**What is deleted is gone from a feed for everybody who opens it afterwards.** Each person has a feed of their own, which begins with the rows as they are when they first open it. Three things to know:

- **The same person can read back up to four hours of their own feeds:** a row that was written and deleted in that time, or an old value. Also if they were taken out of the workspace and added again
  meanwhile.
- **Give each person a `userId` of their own.** People who share one share that feed, and what was deleted from it.
- **Electric keeps what was deleted on its own disk** until it is started with an empty one. See [Run Electric](#run-electric).

## Say what syncs

One key, inside the `entity:` block:

```yaml
entity:
  name: task
  plural: tasks
  sync: electric                              # a feed; every row of it is loaded
  # sync: { mode: electric, load: on_demand } # a feed whose rows are loaded as screens ask for them
  # sync: api                                 # asked for over HTTP
```

- **Nothing is a feed until something says so.** With no `sync:`, an entity takes `frontend.sync.mode`, which is `api` unless
  you write `electric`. That line, in `codegen.config.yaml`, asks for a feed of every entity with a way in over HTTP:

  ```yaml
  frontend:
    sync:
      mode: electric
  ```

  It counts only in a project that generates a frontend. In any other, an entity with no `sync:` is `api`.
- `entity new` names every feed, and says which of them only follow the project's mode.
- **The client graph only joins what is live.** A relation from a live entity to one that isn't (or through a junction
  that isn't a feed) is left out of the generated graph, and `entity new` warns, naming the `sync: electric` line that
  brings it in. Using the relation doesn't compile. A base and its kinds still share one mode.
- **A junction is a feed exactly when both the entities it joins are.** It has no `sync:` key of its own. With
  `sync: electric` on both, their links stream beside them, whatever the project's mode and with a frontend or without. With
  `sync: api` on an entity, its links stay out with it. The feed holds a link while both the rows it joins are in sight.
  Whoever may read one of the two entities may open it.
  When only one of the two is a feed, `entity new` names the other.
- **After you turn on both entities of a junction, run `entity new --all` and then `junction new --all`.** The first makes the
  links a feed. Only the second writes the junction's repository, with the check that stops the app when a class of yours
  [narrows its rows](sync-gateway.md#if-your-app-decides-who-sees-a-row). Until it has run, the links are live without that check.
- A junction's feed is named after both (`note_tags`). `entity new` stops when an entity's feed would have the same name.
- **A table too big to load whole says `load: on_demand`.** For now the generated frontend reads it, and its whole family, over REST: it is not live. `entity new` says so.
- **A write never goes through a feed.** The generated `useCreate…`, `useUpdate…` and `useDelete…` hooks send it over HTTP, whichever way
  the entity syncs, and resolve with the server's answer. On a live entity, a new or changed row shows when the feed delivers it, which
  can be a moment after the hook has resolved.
- `api: false` means no way in over the network. Such an entity has no feed and no collection in the browser, whatever
  the project's mode. Writing `sync: electric` on it is an error.
- An entity whose rows belong to one person (`user_tracking`) can't be a feed yet, nor can one that follows such a row.
  Nor can any entity on SQLite. `entity new` stops, and lists every entity to write `sync: api` on.

`codegen project sync` prints the feeds: the table of each, the column that keeps tenants apart, the permission that
opens it ([What opens a feed](sync-gateway.md#what-opens-a-feed)), and every table its rule reads.

## In your React app

Put `<Session of={…}>` around the page, so it knows whose rows it holds: until it does, no feed is asked for. What the page then does by itself and what you write is
[The generated frontend](sync-gateway.md#the-generated-frontend).

## Set up the database

When an entity syncs, `entity new` writes `<paths.generated>/sync/electric.sql`. When none does, it removes the file.

**1. Turn on logical replication.** Postgres needs `wal_level = logical`. It is a server setting and takes a restart, so
no SQL file can set it.

**2. Apply the file after your migrations, each time they run,** as the login that runs them: the database's owner. It
does not have to be a superuser. It can be run again safely:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f src/generated/sync/electric.sql
```

It makes the login `electric_user` and the publication `electric_publication_default` when they are missing, and lets the
login use the schema the tables are in. Then, for every table a feed reads, it:

- sets `REPLICA IDENTITY FULL`, so Electric can tell which feeds a changed row leaves. Whole rows, every column, go into
  the write-ahead log. Electric sends on only the columns a feed asks for;
- grants `SELECT` on that table;
- adds the table to the publication.

**It ends by taking back what no feed reads any more,** of this project's own tables: the ones of your entities and junctions,
listed in it by name. The login loses the `SELECT` it was given on such a table, and the table leaves the publication. The output has a line for each.

- **When an entity stops being a feed, apply the file again.** Until then its rows are still published, and the login may still read them.
- **Screens of the version before lose that feed within about a minute.** To avoid it in such a release, apply the file after the old version is gone, and not with the migrations:
  a feed that is new in it opens only then.
- **After a rollback, wait until the feed answers with an error (`feed_busy`), about a minute, and then apply that version's file.** Electric looks at its publication only now and
  then. Given back sooner, a feed that was open misses what was written in between, and still shows a part whose owner was hidden in between, until that person's next window (four hours at most).
  A part's feed can go on wrong after that: new rows of an owner that was made in between don't arrive in a feed opened later either. If it happened, start Electric once with an empty disk (see [Run Electric](#run-electric)).
- **Any other table is left as it is:** another app's in the same database, a view, a table you made yourself. [The check](#check-a-database) names each one the
  login may read, or that is published, with the statement that ends it. Whether to run it is yours to decide.
- **When you delete an entity's YAML, the file no longer knows its table,** so that falls to the check too. To let the file do it, write `sync: api` on the entity, generate
  and apply the file, and delete the YAML after that.
- On one of those tables, it takes back a `SELECT` somebody gave the login by hand as well: it can't tell who gave it.
- It ends only what whoever runs it may: on their own tables, and in a publication that is theirs. A right the login has as everyone, through a role, or
  as the table's owner stays. The check names all of it.
- A table's replica identity stays full. To put it back: `ALTER TABLE … REPLICA IDENTITY DEFAULT`.

**When the last feed goes, `entity new` removes the file,** and nothing takes back what it gave. Run
[the check](#check-a-database) once more: it fails, and prints the statements to run.

**Two apps with feeds in one database** share the login and the publication, whose names are the same in every app. Neither's file touches the other's tables,
**unless both have the same table as an entity.** Then the file of the one that doesn't stream it closes the other's feed, and the other's next deploy gives it back, with the
hole of a quick rollback when both run close together. For such a table, write `sync: electric` on it in both, or keep it out of the other's YAML.

The check of each fails on the other's tables, because the login reads more than that app's feeds do. For a check that passes, give each app a database of its own.

Some of these tables may have no feed of their own: the owner of a part, the base of a kind, a kind that has an owner. Their
rows decide which others are in sight, so Electric must see them change too. A new table that you don't apply the file for never moves in the
browser, and nothing reports an error.

**3. Set the login's password, once, by hand.** The file never holds it:

```sql
ALTER ROLE electric_user LOGIN PASSWORD '...';
```

To make the login, the owner needs `CREATEROLE` and `REPLICATION` itself. Where only your database provider may give
those, make the login the provider's way first. The file leaves a role that exists as it is.

## Keep that login on the server

`electric_user` can read only the tables it was granted. But it has Postgres's `REPLICATION` right, which Electric can't
work without, and that right is not given per table. **Whoever holds this login can follow the changes of every table in
the database**, the ones with no feed included. So:

- keep it on the server, in the place your other secrets are;
- give it to Electric and to nothing else: not to the app, a script, a dashboard or a person;
- never send it to a browser.

## Run Electric

```bash
docker run --rm -p 3000:3000 \
  -e DATABASE_URL="postgresql://electric_user:<password>@<host>:5432/<database>" \
  -e ELECTRIC_MANUAL_TABLE_PUBLISHING=true \
  -e ELECTRIC_SECRET="<a long random value>" \
  -e ELECTRIC_MAX_SHAPES=<far above one day's feeds> \
  electricsql/electric:1.7.10
```

- `DATABASE_URL` is the login from step 3, not the database's owner.
- `ELECTRIC_MANUAL_TABLE_PUBLISHING=true` keeps Electric from changing the publication or a table itself. It could not
  as this login. A feed of a table that is not published is then refused, with a message that names the table.
- `ELECTRIC_SECRET` is what a request to Electric must carry. It stays on the server too, and [the app takes the same one](sync-gateway.md#set-it-up). The app doesn't start without it.
  Electric does start with an empty one, so check what it was given: a compose file passes on an `ELECTRIC_SECRET=` that nobody filled in.

codegen's own tests run 1.7.10 in just this way, without the limit.

**How many feeds Electric holds.** Each person makes a new one of each feed they open every four hours, so at most people × feeds × 7 in a day (six windows, and the start of a seventh). Electric tidies up none of them by itself:

- **Without `ELECTRIC_MAX_SHAPES` it keeps every feed on its disk, deleted words included,** until it is started with an empty disk. Do that now and then, at a quiet hour: stop it, empty its storage folder, start it. Every open page then
  loads its rows again, and loses none.
- **`ELECTRIC_MAX_SHAPES` is an emergency brake, not a way to tidy up.** Set it far above one day's feeds. When it is passed, every page with a feed of a part loads it anew at once, those in use too; expect the same of links and of kinds
  of a base.
- **Limit who may make workspaces.** A person has a feed of each kind in every workspace they are in, so somebody who can make workspaces without end can make feeds without end.

## Check a database

```bash
codegen project sync --check --database-url "$DATABASE_URL"
```

It only reads, and exits 1 on an error. Put it in the deploy, after `electric.sql`. It needs the `pg` package in your
project.

| It fails on | What to do |
|---|---|
| the login is missing, can't log in, or may not replicate | apply the file, then set the password |
| the login may not connect to this database | run the statement it prints |
| a table is missing | run the migrations, then apply the file |
| a table is not published, has no full replica identity, or may not be read (its schema may not be used, too) | apply the file |
| the login may read a table or a view that no feed reads | apply the file, or do what the message says |
| a table no feed reads is published | apply the file, or run the statement it prints |
| the publication takes in every table, or a whole schema | run the command it prints, as a superuser. It makes the publication again in one step with the file, so that no change is lost in between. The app's reads and writes of the feeds' tables wait while it runs. If another app's feeds use the publication, add its file to the same command, with a second `-f`: without it they are left out. Then `ALTER PUBLICATION electric_publication_default OWNER TO` the login that runs your migrations |
| no index starts with a feed's tenant column | run the migrations: the generated table has one |

The login must not read more than the feeds do, so the check asks Postgres what it *may* read, however it came to: a
grant to it, a grant to everyone, a role it is a member of, a table it owns, or being a superuser. Each message says
which, and how to end it. What an extension made is left out, and so are Postgres's own schemas.

It warns, and does not fail, on a foreign key with no index in a feed that is loaded on demand. Add an entry for the key, a
relationship's included, under the entity's `indexes:`, and make a migration:

```yaml
indexes:
  - fields: [project_id]
```

On a `tenant_scoped` entity that index starts with the tenant column, which serves the feed: it filters on both.

Without `--database-url` it reads only your YAML, and says `database not checked`. That is not a pass. In `--json` it is
`"database": "not_checked"`.
