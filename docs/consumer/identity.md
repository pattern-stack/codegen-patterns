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

## How a second person joins

1. Bob signs in. Your sign-in creates his row in `users`, and should fill in his name: nothing else does.
2. Bob reads his own id at `GET /users/me` and tells it to Ann.
3. Ann, an owner or admin, sends `POST <prefix>/memberships` with `{ "userId": "<Bob's id>", "role": "member" }`.

**Adding somebody by id does not ask them.** Whoever knows a user's id can add that user to a workspace of their own, and then sees their
name in its member list. Invitations that the person accepts come later.

## A row that points at a person

"Assigned to" points at the `user`:

```yaml
relationships:
  assignee: { type: belongs_to, target: user, foreign_key: assignee_id, nullable: true }
```

The page offers the people of the [member list](#the-member-list): `user.id` is what the row stores, and a task's read
gives `assigneeId` alone, so the page takes the name from the same list. Don't point at `membership`: that key would stop
a member who was ever assigned anything from being removed. Somebody who leaves stays on their rows, and is no longer in
the list.

**Today the write takes any user's id, a stranger's too,** so an app that takes the id from a request checks it against
the member list first. On Hono, a service of your own ([your own code](../../consumer-skills/codegen/on-hono.md#your-own-code)):

```ts
// src/assign/assign.service.ts
import { Access } from '@pattern-stack/codegen/runtime/access/index';
import { MissingReferenceError } from '@pattern-stack/codegen/runtime/db-constraint-errors';
import { pickOutput } from '@pattern-stack/codegen/runtime/http/output';
import type { Permission } from '../generated/permissions';
import type { WorkspacesModule } from '../generated/workspaces-module';
import { TaskOutputSchema } from '../modules/work/tasks/dto/task-output.dto';
import type { TaskService } from '../modules/work/tasks/task.service';

export class AssignService {
  private readonly access = new Access<Permission>();

  constructor(
    private readonly tasks: TaskService,
    private readonly workspaces: WorkspacesModule['service'],
  ) {}

  /** Give a task to somebody in this household. Anybody else's id is refused as one that names nobody: a 422. */
  async assign(taskId: string, userId: string) {
    this.access.require('task.update');
    const members = await this.workspaces.listMembers();
    if (!members.some((member) => member.user.id === userId)) {
      throw new MissingReferenceError('assignee_id', userId, 'users');
    }
    return pickOutput(TaskOutputSchema, await this.tasks.update(taskId, { assigneeId: userId }));
  }
}
```

Its module has `dependsOn: ['work', 'workspaces']` and is given `work.task.service` and `workspaces.service`; its route
has `requesterStep` before it. **Only your own route checks.** The generated create and update routes, and the MCP tools,
still take any id.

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
