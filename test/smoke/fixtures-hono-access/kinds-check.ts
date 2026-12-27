/**
 * A base that doesn't pass a grant on to its kinds (ACCESS-2c-2, gate 6): `asset` says `grant_children_automatically: false`
 * and nobody holds `image.delete`, so an image can't be removed through its base either. In process, over the app's own
 * composition, on the smoke's Postgres: one connection, so a check that waits for a second one hangs.
 */
import { composeApp } from './compose';
import { createApp } from './generated/http';
import type { Permission } from './generated/permissions';
import { assets, type Asset } from './modules/files/assets/asset.entity';
import type { AssetService } from './modules/files/assets/asset.service';
import { images } from './modules/files/images/image.entity';
import { captions } from './modules/hr/captions/caption.entity';
import type { AlbumService } from './modules/hr/albums/album.service';
import { memos } from './modules/hr/memos/memo.entity';
import type { MemoService } from './modules/hr/memos/memo.service';
import { photos } from './modules/hr/photos/photo.entity';
import { documents } from './modules/work/documents/document.entity';
import { asActor } from './shared/access/testing';
import { systemActor, type RequesterContext } from './shared/base-classes/tenant-context';
import { ForbiddenError, NotFoundError } from './shared/errors';

const assert: (ok: unknown, what: string) => asserts ok = (ok, what) => {
  if (!ok) throw new Error(`kinds-check: ${what}`);
};
const NOTHING = '00000000-0000-4000-8000-000000000000';

const app = composeApp();
await app.start();
try {
  const { db } = app.system('database');
  const access = app.system('access');
  const files = app.module('files');
  const service = files.asset.service;
  const as = (role: string): RequesterContext => ({ userId: NOTHING, roles: [role] });
  const by = <T>(who: RequesterContext, fn: () => Promise<T>): Promise<T> => access.runAs(who, fn);
  const owner = as('owner');
  const librarian = as('librarian');

  const refusal = async (who: RequesterContext, fn: () => Promise<unknown>): Promise<unknown> =>
    by(who, fn).then(
      (value) => ({ answered: value }),
      (err: unknown) => err,
    );
  const refused = async (who: RequesterContext, permission: string, fn: () => Promise<unknown>, what: string): Promise<void> => {
    const err = await refusal(who, fn);
    assert(err instanceof ForbiddenError && err.details?.['permission'] === permission, `${what} is a 403 for ${permission}: ${String(err)} ${JSON.stringify(err)}`);
  };
  const rows = async () => ({ assets: (await db.select().from(assets)).length, images: (await db.select().from(images)).length });

  const upload = (name: string): Promise<Asset> => by(owner, () => service.create({ kind: 'upload', name }));
  const image = (name: string) => by(owner, () => files.image.service.create({ name, width: 1 }));
  const [readme, photo] = [await upload('readme'), await image('photo')];

  // An upload is the base's own: whoever holds `asset.delete` removes it.
  const going = await upload('going');
  await by(owner, () => service.delete(going.id));
  assert((await rows()).assets === 2, 'the upload is gone');

  // An image is not: not through its base, not through its own service, not for the app's own work, and both rows stay.
  await refused(owner, 'image.delete', () => service.delete(photo.id), "an image's delete through its base");
  await refused(owner, 'image.delete', () => files.image.service.delete(photo.id), "an image's delete through its own service");
  await refused(systemActor(null), 'image.delete', () => service.delete(photo.id), "an image's delete by the app's own work");
  const left = await rows();
  assert(left.assets === 2 && left.images === 1, `raw SQL finds both rows of the image: ${JSON.stringify(left)}`);

  // A change follows the same rule, and whoever holds the kind's permission too may make it.
  await refused(librarian, 'image.update', () => service.update(photo.id, { name: 'renamed' }), "an image's change through its base");
  assert((await by(librarian, () => service.update(readme.id, { name: 'read me' }))).name === 'read me', 'an upload may be changed');
  assert((await by(owner, () => service.update(photo.id, { name: 'a photo' }))).name === 'a photo', 'who holds image.update changes it through the base');

  // Read on the caller's own transaction: an image made in it is found there, and refused there.
  await refused(
    owner,
    'image.delete',
    () => db.transaction(async (tx) => {
      const made = await files.image.service.create({ name: 'in here', width: 2 }, tx);
      await service.delete(made.id, tx);
    }),
    'an image made in the same transaction',
  );
  assert((await rows()).images === 1, 'and that transaction left nothing');

  // No such row: not found, there and then.
  for (const [what, fn] of [
    ['delete', () => service.delete(NOTHING)],
    ['update', () => service.update(NOTHING, { name: 'x' })],
  ] as const) {
    const err = await refusal(owner, fn);
    assert(err instanceof NotFoundError && err.message === `Asset ${NOTHING} not found`, `${what} of a missing id: ${String(err)}`);
  }

  // Reading across kinds: refused, not left out, unless only what may be seen is asked for.
  await refused(librarian, 'image.read', () => service.findAllKinds(), 'every kind');
  await refused(librarian, 'image.read', () => service.findAllKinds({ kinds: ['upload', 'image'] }), 'uploads and images');
  await refused(librarian, 'image.read', () => service.listKind('image'), "a list of the kind");
  await refused(librarian, 'image.read', () => service.countKind('image'), "a count of the kind");
  await refused(librarian, 'image.read', () => service.findKindById(photo.id), 'one row that is an image');
  const uploads = await by(librarian, () => service.findAllKinds({ kinds: ['upload'] }));
  assert(uploads.length === 1 && uploads[0]!.id === readme.id, `uploads alone: ${JSON.stringify(uploads)}`);
  assert((await by(librarian, () => service.findKindById(readme.id)))?.id === readme.id, 'one row that is an upload');
  assert((await by(librarian, () => service.findKindById(NOTHING))) === null, 'no such row says nothing');
  assert((await by(librarian, () => service.countKind('upload'))) === 1, 'a count of uploads');
  assert((await by(owner, () => service.findAllKinds())).length === 2, 'the owner reads every kind');

  // The default setting: `document` passes a grant on, and the owner was granted its context. That context isn't the memo's, and
  // a photo is a part of its album, so holding every permission of a document opens neither, by its service or by its route.
  const work = app.module('work');
  const hr = app.module('hr');
  const made = await asActor({ holds: ['memo.create', 'album.create', 'album.update'], tenantId: null }, async () => {
    const album = await hr.album.service.create({ name: 'trip' });
    return {
      memo: (await hr.memo.service.create({ title: 'raise', body: 'ten percent' })).id,
      photo: (await hr.photo.service.create({ title: 'beach', width: 3, albumId: album.id })).id,
    };
  });
  const seen = async () => ({
    documents: (await db.select().from(documents)).map((d) => `${d.kind} ${d.title}`).sort(),
    memos: (await db.select().from(memos)).map((m) => m.body),
    photos: (await db.select().from(photos)).map((p) => p.width),
  });
  const before = await seen();
  const docs = work.document.service;
  for (const [id, kind, reads, writes] of [[made.memo, 'memo', 'memo.read', 'memo'], [made.photo, 'photo', 'album.read', 'album']] as const) {
    await refused(owner, writes === 'memo' ? 'memo.delete' : 'album.update', () => docs.delete(id), `a ${kind}'s delete through document`);
    await refused(owner, `${writes}.update`, () => docs.update(id, { title: 'taken' }), `a ${kind}'s change through document`);
    await refused(owner, reads, () => docs.findKindById(id), `a ${kind} read through document`);
    await refused(owner, reads, () => docs.listKind(kind), `every ${kind} through document`);
    await refused(owner, reads, () => docs.findAllKinds({ kinds: [kind] }), `the ${kind}s among all kinds`);
  }
  // A new draft copies the captions on an edition's pages, so whoever may add none makes no draft of one that has some.
  const CHANGES = ['album.create', 'album.update'] as const;
  const edition = await asActor({ holds: [...CHANGES, 'caption.create'], tenantId: null }, async () => {
    const album = await hr.album.service.create({ name: 'printed' });
    const draft = await hr.albumEdition.service.create({ albumId: album.id });
    await hr.caption.service.create({ title: 'one', words: 'the beach', albumEditionId: draft.id });
    await hr.albumEdition.service.publish(draft.id);
    return draft.id;
  });
  const words = async () => (await db.select().from(captions)).map((c) => c.words);
  const drafted = (holds: readonly Permission[]) =>
    asActor({ holds, tenantId: null }, () => hr.albumEdition.service.draftFrom(edition).then((made) => made.id, (err: unknown) => err));
  const stopped = await drafted(CHANGES);
  assert(stopped instanceof ForbiddenError && stopped.details?.['permission'] === 'caption.create', `a draft without caption.create: ${String(stopped)}`);
  assert((await words()).length === 1, `and no caption was copied: ${JSON.stringify(await words())}`);
  const copy = await drafted([...CHANGES, 'caption.create']);
  assert(typeof copy === 'string' && JSON.stringify(await words()) === JSON.stringify(['the beach', 'the beach']), `with it, the caption is copied: ${String(copy)} ${JSON.stringify(await words())}`);

  const plain = await by(owner, () => docs.create({ kind: 'upload', title: 'scan' }));
  await by(owner, () => docs.delete(plain.id));

  // And by the route, as the same owner signed in.
  const http = createApp(app, { listenOn: '127.0.0.1' });
  const person = await access.runAs(systemActor(null), () => app.module('identity').user.service.create({ email: 'owner@kinds.test', displayName: 'owner' }));
  const call = async (method: string, path: string, workspace?: string, body?: object) => {
    const headers = { host: 'localhost', 'X-Smoke-Principal': person.id, ...(workspace ? { 'X-Workspace': workspace } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    const res = await http.fetch(new Request(`http://smoke.test${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: res.status, body: (await res.text().then((t) => (t === '' ? null : JSON.parse(t)))) as Record<string, any> | null };
  };
  const workspace = (await call('POST', '/workspaces', undefined, { name: 'k', slug: 'k' })).body!.workspace.id as string;
  for (const [id, permission] of [[made.memo, 'memo'], [made.photo, 'album']] as const) {
    const changed = await call('PATCH', `/documents/${id}`, workspace, { title: 'taken' });
    assert(changed.status === 403 && changed.body!.permission === `${permission}.update`, `PATCH /documents/:id of a ${permission}'s: ${JSON.stringify(changed)}`);
    const removed = await call('DELETE', `/documents/${id}`, workspace);
    assert(removed.status === 403 && removed.body!.permission === (permission === 'memo' ? 'memo.delete' : 'album.update'), `DELETE /documents/:id of a ${permission}'s: ${JSON.stringify(removed)}`);
  }
  assert(JSON.stringify(await seen()) === JSON.stringify(before), `nothing changed: ${JSON.stringify(await seen())}`);

  // eslint-disable-next-line no-console
  console.log("A base that passes its grants on: a kind in another context, and one that is a part, stay closed through its service and its routes.");
  // eslint-disable-next-line no-console
  console.log('A new draft of a version: refused to whoever may not add the kinds it copies, and it does copy them.');
  // eslint-disable-next-line no-console
  console.log("A base that doesn't pass its grants on: an image can't be removed, changed or read through it by a grant on the base alone.");
} finally {
  await app.stop();
}

/** No read of the base takes a kind as an include: it would send the whole image. Never called; `tsc` reads it. */
export async function noKindIncluded(service: AssetService): Promise<void> {
  const image = true as const;
  // @ts-expect-error
  await service.findById(NOTHING, { with: { image } });
  // @ts-expect-error
  await service.findByIds([NOTHING], { with: { image } });
  // @ts-expect-error
  await service.list({ with: { image } });
  // @ts-expect-error
  await service.get(NOTHING, { with: { image } });
  // @ts-expect-error
  await service.page({}, { read: { with: { image } } });
}

/** Nor does a read take a version or a log that keeps a `read` of its own. A plain part is the owner's, and so is a log its author lists in `api.includes`. */
export async function noneReadApartIncluded(albums: AlbumService, memos: MemoService): Promise<void> {
  const all = true as const;
  // @ts-expect-error
  await albums.findById(NOTHING, { with: { changes: all } });
  // @ts-expect-error
  await albums.get(NOTHING, { with: { changes: all } });
  // @ts-expect-error
  await albums.page({}, { read: { with: { changes: all } } });
  // @ts-expect-error
  await albums.get(NOTHING, { with: { editions: all } });
  // @ts-expect-error
  await albums.get(NOTHING, { with: { liveVersion: all } });
  // @ts-expect-error
  await memos.get(NOTHING, { changes: all });
  // @ts-expect-error
  await memos.page({}, { include: { changes: all } });
  // @ts-expect-error
  await memos.listFlat({}, { with: { changes: all } });
  // @ts-expect-error
  await memos.findWithBase(NOTHING, { with: { changes: all } });
  const album = await albums.get(NOTHING, { with: { photos: all, views: all } });
  album.photos.map((photo) => photo.id);
  album.views.map((view) => view.seenFrom);
}
