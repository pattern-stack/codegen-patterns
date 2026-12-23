# Streaming rows to the browser

An entity's rows reach the browser in one of two ways. Either a screen asks for them over HTTP, or
[Electric](https://electric-sql.com) follows the table in Postgres and streams each change as it happens. A streamed
entity is called a **feed**.

This page is about what syncs and what the database needs for it. How a browser opens a feed, through your app and never
from Electric itself, is [Live feeds: tokens and the gateway](sync-gateway.md).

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
- In a project with a frontend, an entity that syncs may only refer to ones that do. To stream one entity that refers to
  others, write `sync: electric` on those too, the ones a junction joins it to included.
- **A junction is a feed exactly when both the entities it joins are.** It has no `sync:` key of its own. With
  `sync: electric` on both, their links stream beside them, whatever the project's mode and with a frontend or without. With
  `sync: api` on an entity, its links stay out with it. The feed holds a link while both the rows it joins are in sight.
  When only one of the two is a feed, `entity new` names the other: it stops there in a project with a frontend, unless
  that one says `api: false`.
- **After you turn on both entities of a junction, run `entity new --all` and then `junction new --all`.** The first makes the
  links a feed. Only the second writes the junction's repository, with the check that stops the app when a class of yours
  [narrows its rows](sync-gateway.md#if-your-app-decides-who-sees-a-row). Until it has run, the links are live without that check.
- A junction's feed is named after both (`note_tags`). `entity new` stops when an entity's feed would have the same name.
- `load: on_demand` is accepted, and the generated collections still load every row. `entity new` says so.
- **A write never goes through a feed.** The generated `useCreate…`, `useUpdate…` and `useDelete…` hooks send it over HTTP, whichever way
  the entity syncs, and resolve with the server's answer. On a live entity, a new or changed row shows when the feed delivers it, which
  can be a moment after the hook has resolved.
- `api: false` means no way in over the network. Such an entity has no feed and no collection in the browser, whatever
  the project's mode. Writing `sync: electric` on it is an error.
- An entity whose rows belong to one person (`user_tracking`) can't be a feed yet, nor can one that follows such a row.
  Nor can any entity on SQLite. `entity new` stops, and lists every entity to write `sync: api` on.

`codegen project sync` prints the feeds: the table of each, the column that keeps tenants apart, the permission that
reads it, and every table its rule reads.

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
- grants `SELECT` on that table, and on no other;
- adds the table to the publication.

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
  electricsql/electric:1.7.10
```

- `DATABASE_URL` is the login from step 3, not the database's owner.
- `ELECTRIC_MANUAL_TABLE_PUBLISHING=true` keeps Electric from changing the publication or a table itself. It could not
  as this login. A feed of a table that is not published is then refused, with a message that names the table.
- `ELECTRIC_SECRET` is what a request to Electric must carry. It stays on the server too.

codegen's own tests run 1.7.10 in just this way.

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
| the login may read a table or a view that no feed reads | do what the message says |
| no index starts with a feed's tenant column | run the migrations: the generated table has one |

The login must not read more than the feeds do, so the check asks Postgres what it *may* read, however it came to: a
grant to it, a grant to everyone, a role it is a member of, a table it owns, or being a superuser. Each message says
which, and how to end it. What an extension made is left out, and so are Postgres's own schemas.

It warns, and does not fail, on a published table that no feed reads, and on a foreign key with no index in a feed that
is loaded on demand.

Without `--database-url` it reads only your YAML, and says `database not checked`. That is not a pass. In `--json` it is
`"database": "not_checked"`.
