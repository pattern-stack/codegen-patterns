/**
 * Every way in asks (ACCESS-2c-2), over the app's own composition.
 *
 * Gate 4: each command in `COMMANDS`, run as somebody who holds nothing, is a refusal that names the permission its service
 * method needs; and holding that alone, it gets past it. The number run is the table's, so a command nobody wrote a row for
 * fails. (The workspace operations have rights of their own, `ROLE_RIGHTS`, until ACCESS-3.)
 *
 * Gates 3 and 8: a link's service. Every method asks; and somebody who may change either of the two it joins links them,
 * from that side and through the link's own service.
 */
import { invokeCommand } from './shared/commands';
import { composeApp } from './compose';
import { COMMANDS, workspaceOperations } from './generated/commands';
import type { Permission } from './generated/permissions';
import { projects } from './modules/work/projects/project.entity';
import { tags } from './modules/work/tags/tag.entity';
import { projectTags } from './modules/project-tags/project-tag.entity';
import { createProjectTagRepository, createProjectTagService } from './modules/project-tags/project-tag.wiring';
import { ProjectRepository } from './modules/work/projects/project.repository';
import { TagRepository } from './modules/work/tags/tag.repository';
import { asActor, assertEveryMethodAsks } from './shared/access/testing';
import { ForbiddenError } from './shared/errors';

const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`asks-check: ${what}`);
};
const ID = '00000000-0000-4000-8000-000000000001';
const TENANT = '00000000-0000-4000-8000-0000000000aa';

/** Each command: a valid input, and the permission its operation needs. */
const CALLS: Record<string, { input: object; needs: Permission }> = {
  ...Object.fromEntries(
    (['album', 'asset', 'document', 'image', 'memo', 'project', 'tag'] as const).flatMap((entity) => {
      const values = {
        album: { name: 'a' },
        asset: { kind: 'upload', name: 'a' },
        document: { kind: 'upload', title: 'a' },
        image: { name: 'a', width: 1 },
        memo: { title: 'a', body: 'b' },
        project: { title: 'a' },
        tag: { label: 'a' },
      }[entity];
      // A row's kind never changes, so an update doesn't take the key, not even without a value (HTTP-1).
      const { kind: _kind, ...changes } = { kind: undefined, ...values };
      return [
        [`${entity} find`, { input: { id: ID }, needs: `${entity}.read` }],
        [`${entity} list`, { input: {}, needs: `${entity}.read` }],
        [`${entity} create`, { input: values, needs: `${entity}.create` }],
        [`${entity} update`, { input: { id: ID, ...changes }, needs: `${entity}.update` }],
        [`${entity} delete`, { input: { id: ID }, needs: `${entity}.delete` }],
      ] as const;
    }),
  ),
  'project search': { input: {}, needs: 'project.read' },
  // A part: reading one reads its album, changing one changes it.
  'photo find': { input: { id: ID }, needs: 'album.read' },
  'photo list': { input: {}, needs: 'album.read' },
  'photo create': { input: { title: 'a', width: 1, albumId: ID }, needs: 'album.update' },
  'photo update': { input: { id: ID, width: 2 }, needs: 'album.update' },
  'photo delete': { input: { id: ID }, needs: 'album.update' },
  // A log with a `read` of its own.
  'album-view find': { input: { id: ID }, needs: 'album_view.read' },
  'album-view list': { input: {}, needs: 'album_view.read' },
  'album-view create': { input: { seenFrom: 'a', albumId: ID }, needs: 'album.update' },
};

const app = composeApp();
await app.start();
try {
  const own = COMMANDS.filter((command) => !workspaceOperations.some((w) => w.name === command.name));
  assert(own.length > 0 && own.length === COMMANDS.length - workspaceOperations.length, 'the workspace operations are the only ones left out');
  const without = own.map((c) => c.name).filter((name) => CALLS[name] === undefined);
  assert(without.length === 0 && Object.keys(CALLS).length === own.length, `every command has a row: ${without.join(', ')} (${own.length} commands, ${Object.keys(CALLS).length} rows)`);
  for (const command of own) {
    const { input, needs } = CALLS[command.name]!;
    const refused = await asActor({ holds: [], tenantId: TENANT }, () => invokeCommand(command, app, input, {}));
    assert(!refused.ok && refused.refusal.reason === 'forbidden', `${command.name} is refused somebody who holds nothing: ${JSON.stringify(refused)}`);
    const { data } = refused.refusal;
    assert(data?.['code'] === 'not_granted' && data['permission'] === needs, `${command.name} names ${needs}: ${JSON.stringify(data)}`);
    const past = await asActor({ holds: [needs], tenantId: TENANT }, () => invokeCommand(command, app, input, {}));
    assert(past.ok || !['forbidden', 'unauthorized'].includes(past.refusal.reason), `${command.name} is let past by ${needs} alone: ${JSON.stringify(past)}`);
  }

  const { db } = app.system('database');
  const work = app.module('work');
  // No module offers a link's service, but any code can build one: it has a check of its own.
  const links = createProjectTagService({
    repository: createProjectTagRepository(db),
    left: new ProjectRepository(db),
    right: new TagRepository(db),
    eventBus: null,
  });
  await assertEveryMethodAsks(links, {
    findById: [ID],
    findByIds: [[ID]],
    list: [],
    count: [],
    exists: [ID],
    findByProjectId: [ID],
    findByTagId: [ID],
    listAssoc: ['left', ID],
    attach: [ID, ID, {}],
    detach: [ID, ID],
    setPrimary: [ID, ID],
  });

  const made = await asActor({ holds: ['project.create', 'tag.create'], tenantId: TENANT }, async () => ({
    project: (await work.project.service.create({ title: 'linked' })).id,
    tag: (await work.tag.service.create({ label: 'red' })).id,
  }));
  const linked = async () => (await db.select().from(projectTags)).length;
  assert((await db.select().from(projects)).length > 0 && (await db.select().from(tags)).length > 0, 'both ends are there');
  for (const holds of [['project.update'], ['tag.update']] satisfies Permission[][]) {
    await asActor({ holds, tenantId: TENANT }, async () => {
      await links.attach(made.project, made.tag);
      assert((await linked()) === 1, `${holds.join()} links them through the link's service`);
      await links.detach(made.project, made.tag);
      if (holds[0] === 'project.update') {
        await work.project.service.attachTag(made.project, made.tag);
        assert((await linked()) === 1, 'and from its own side: the second question refuses nothing the first allowed');
        await work.project.service.detachTag(made.project, made.tag);
      }
      assert((await linked()) === 0, 'and takes the link away');
    });
  }
  const refusal = async (fn: () => Promise<unknown>) => {
    const err = await asActor({ holds: ['project.read', 'tag.read'], tenantId: TENANT }, () => fn().then(() => null, (e: unknown) => e));
    assert(err instanceof ForbiddenError, `somebody who only reads both links nothing: ${String(err)}`);
    return err.message;
  };
  assert((await refusal(() => links.attach(made.project, made.tag))).startsWith('this needs one of the permissions project.update, tag.update, '), 'the refusal names both');
  assert((await refusal(() => work.project.service.attachTag(made.project, made.tag))).startsWith('this needs the permission project.update, '), 'from one side, that one');
  assert((await linked()) === 0, 'and nothing was linked');

  // eslint-disable-next-line no-console
  console.log(`${own.length} commands, each refused by the permission it needs and let past by it alone; a link by whoever may change either end.`);
} finally {
  await app.stop();
}
