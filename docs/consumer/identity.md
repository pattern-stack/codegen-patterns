# Consumer Setup: identity

> Part of the [Consumer Setup](../CONSUMER-SETUP.md) reference. `codegen subsystem install identity` gives an app users, workspaces and
> memberships. A household, team, company or club whose people share rows is a workspace: don't write an entity for it, nor for its members.

## Routes

`<prefix>` is empty when a request names its workspace in the `X-Workspace` header (`identity.workspace_from: header`, the default), and
`/w/:workspaceId` when it names it in the path.

| What | HTTP | tRPC | MCP tool |
|---|---|---|---|
| Create a workspace; you become its owner. Body `{ name, slug }` | `POST /workspaces` | `workspaces.create` | `create_workspace` |
| List your workspaces, with your role in each | `GET /workspaces/mine` | `workspaces.listMine` | `list_my_workspaces` |
| List who is in this workspace | `GET <prefix>/memberships` | `memberships.list` | `list_members` |
| Add a user. Body `{ userId, role }` | `POST <prefix>/memberships` | `memberships.add` | not offered |
| Change a member's role. Body `{ role }` | `PATCH <prefix>/memberships/:userId` | `memberships.changeRole` | not offered |
| Remove a member (yourself, to leave) | `DELETE <prefix>/memberships/:userId` | `memberships.remove` | not offered |
| Who you are | `GET /users/me` | `users.me` | `get_me` |

Identity's three entities have no other routes.

## The member list

```json
[{ "user": { "id": "…", "displayName": "Ann" }, "role": "owner" }, { "user": { "id": "…", "displayName": null }, "role": "member" }]
```

- Oldest member first. No input and no paging: it is the workspace the request names. With none named it is a 400 `workspace_required`.
- Each `user` is the `shapes.reference` of your `user.yaml`: the id and the columns listed there. The vendored file lists `display_name`.
  With no `shapes:` it is the id alone. Don't list `email` unless everybody in a workspace may see everybody's address.
- A name nobody filled in is `null`. The email never stands in for it.
- It asks for `membership.list_members`. The install grants it to `owner`, `admin` and `member`, in the grant set `see_members` of
  `codegen.config.yaml`. Take the set from a role and that role gets a 403. If your app has no role of one of those names, nothing is granted:
  the install lists the permission under `access.nobody` and says so.
- Don't grant `membership.read` for this. `membership` isn't tenant scoped, so `read` on it means every workspace's memberships.

## Who you are

`GET /users/me` answers your own `id`, `email` and the same reference columns. It takes nothing, needs no workspace and no permission.

## When somebody is taken out while their page is open

Every generated route that is asked in a workspace they aren't in answers 403 with the `code` `not-a-member`. Three answer all the same, because they ask
nothing of a workspace: `GET /workspaces/mine`, `GET /users/me` and `POST /workspaces`, over tRPC too, and also where what the request names is no id at all. An MCP connection is refused
whole: it names one workspace for as long as it is open.

So on a `not-a-member`, a page asks for `/workspaces/mine` again, and shows another workspace or none.

What a refusal says can be shown as it is: identity's name no person and no workspace by its id. To decide something, read the
`code`, not the sentence.

## People on your rows

Point a row at the person, not at their membership: a key onto `membership` would stop a member who was ever named on a row from being removed.

```yaml
# entities/purchase.yaml
tenant_scoped: true
relationships:
  paid_by: { type: belongs_to, target: user, foreign_key: paid_by_id }
```

Every answer then has `"paidBy": { "id": "…", "displayName": "Bob" }`, the same reference columns as the member list. For a form, offer the people
of `GET <prefix>/memberships` and send the `user.id`.

`seen_through: membership` in `user.yaml` is what does this. It says whom a request sees:

| Who asks | Sees |
|---|---|
| Anybody who names a workspace: a member, support staff, a job, an API key with a role | its members, and themselves |
| A person who names none | themselves |
| The app itself, naming none: `systemActor(null)`, as your sign-in runs | everybody |
| Code inside `withAllTenants` | everybody |
| An API key with a role that names none, or nobody | nobody |
| Code with no requester, such as an event subscriber | it throws: run it as `systemActor(workspaceId)` |

- **A write may name only somebody it sees.** Any other id is a 422 `foreign_key_violation`, the same for a stranger, for somebody who left and for an id of nobody.
- **When somebody leaves,** `paidBy` reads `null` and `paidById` stays. The row can still be changed, and sent back whole. To keep the name, write it on the row
  (`paid_by_name: { type: string, nullable: true }`).
- To write to somebody who left, or to look across workspaces, put `withAllTenants` around that one read.
- `userId` on your requester has to be the `id` of the person's row in `users`, not the sign-in provider's own id.
- `?include=paidBy` is refused: an include gives the whole row, the email too.
- In a route of your own, [`publicPurchase(row)`](../CONSUMER-SETUP.md#what-a-route-of-your-own-gives-out) shows the same reference, also when you read the
  whole person. `publicUser(row)` is the person's own row, the email too: for their own page, not for a list.

## How a second person joins

1. Bob signs in. Your sign-in creates his row in `users`, and should fill in his name: nothing else does.
2. Bob reads his own id at `GET /users/me` and tells it to Ann.
3. Ann, an owner or admin, sends `POST <prefix>/memberships` with `{ "userId": "<Bob's id>", "role": "member" }`.

**No route takes an email.** An app that adds people by email looks the id up in its own code, as the app:
`app.system('access').runAs(systemActor(null), () => app.module('identity').user.service.findByEmail(email))` (the role `system` needs `user.read`,
as sign-in does). A person's own request doesn't find somebody who shares no workspace with them. Answer the person the same way whether or not
the email was found, or your route says who has an account.

**Adding somebody by id does not ask them.** Whoever knows a user's id can add that user to a workspace of their own, and then sees their
name in its member list and on its rows. Invitations that the person accepts come later.

## An app that installed identity before the member list

The vendored YAML is yours, so an upgrade doesn't change it. Until you add one line, everybody who asks for the member list gets a 403, and
`entity new` doesn't tell you. In `entities/identity/membership.yaml`, at the top level:

```yaml
permissions: [list_members]
```

The next `codegen entity new --all` then stops until the permission is decided, and prints what to write in `codegen.config.yaml`. To name
people in the list, also give `entities/identity/user.yaml` a reference:

```yaml
shapes:
  reference: [display_name]
```

To have their names on your rows too, add `seen_through: membership` there, at the top level. The [changelog](../../CHANGELOG.md) says what else then changes.
