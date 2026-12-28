# @pattern-stack/storage

One interface for keeping files, whatever keeps them. An app writes down which store it uses; nothing else in it changes.

```ts
import { openStore } from '@pattern-stack/storage';

const files = await openStore({ backend: 'local', folder: './data/files' });

const key = `invoices/0042/${crypto.randomUUID()}.pdf`;
const { size, sha256 } = await files.put(key, body, { contentType: 'application/pdf' });
const file = await files.get(key);
return new Response(file.body, { headers: { 'content-type': file.contentType } });
```

| Backend | Settings | For |
|---|---|---|
| `memory` | none | Tests. Gone when the process ends. |
| `local` | `folder` | One machine; several processes may share the folder. macOS and Linux. |
| `s3` | `bucket`, `region`, `accessKeyId`, `secretAccessKey`, and if needed `endpoint`, `pathStyle` | Amazon S3, RustFS, SeaweedFS. Install `@aws-sdk/client-s3` in your app. |

It runs on Bun 1.4 or later and on Node 20 or later, and depends on nothing but, for `s3`, Amazon's client, which is loaded when an S3 store opens.

## The interface

| Method | What it does |
|---|---|
| `put(key, body, { contentType, overwrite })` | Keeps a new file; `body` is bytes or a stream. Answers `key`, `size` and `sha256`. A taken key is refused, unless `overwrite` is `true`. |
| `get(key, { range: { offset, length } })` | Opens a file: its facts, `range` (the bytes you get) and `body`, a web stream. |
| `head(key)` | `key`, `size`, `contentType`, `modifiedAt`; `null` when it isn't there. |
| `delete(key)` | Silent when it isn't there. |
| `list({ prefix, after, limit })` | One page: `files` (without their types), `next`, to hand on as `after`, and `passedOver`. |

- **Whole or not at all.** Until a new file is complete, whoever opens the key gets the old one; if the source breaks, it stays.
- **In the middle of a file** that is written over or deleted, a reader gets the rest of the old one, or a
  `StoreUnavailableError` because the rest is gone (S3). Never a mix of the two.
- **A taken key is refused** with `FileExistsError`, and its file stays as it is. Of many writers of a new key at once, one wins and
  the others get that error. `overwrite: true` writes over the file; of many of those at once, the last one stays.
- **Read `body` to its end or `cancel()` it.** Until then the store holds a file or a connection open.
- **`put` uses its stream up**, also when it fails or refuses the key or the type. A Node stream's error reaches you from `put`, and only there.
- **`passedOver: { count, names }`** is what a page of a list met and can't give: somebody else's file under a name that is no key, or a
  damaged one. `count` is all of them, `names` the first 20. **Somebody else chose those names:** they are for the person who looks
  after the store or runs a copy, not for an app's users or its log.
- **Keys** have only `A-Z a-z 0-9 . _ - /`, at most 400 characters and 200 between two slashes. No slash at either end, no two
  together, and no part that is `.` or `..`. `A` and `a` are two files; `a` and `a/b` can both be files.
- **Order** is by the bytes of the keys: `B` before `a`, `a-b` before `a/b`.

## Saving a file again

Give every save a key of its own, and let the app's row say which file is the current one:

```ts
async function saveInvoice(id: string, body: FileBody) {
  const key = `invoices/${id}/${crypto.randomUUID()}.pdf`;
  const { size, sha256 } = await files.put(key, body, { contentType: 'application/pdf' });
  // Only now: a row never names a file that isn't there. It answers the key it had before.
  const old = await invoices.setFile(id, { key, size, sha256 });
  if (old) await deleteLater(old); // a job of the app's own, a day from now
}
```

- **Whoever is reading** finishes the old file, on every store. So delete it when nobody reads it any more, not at once.
- **A crash between the two** leaves a file that no row names. It harms nobody; a clean-up of the app's can find it with `list`.
- **The same bytes again?** The row has the `sha256`: keep the old key, and delete the new file.

`overwrite: true` is for a key that has to stay the same. On S3, somebody who is reading then may get an error.

## Errors

Each is a `FileStoreError` with a `code` that doesn't change. A message may name the key, never a secret or the folder.

| Class | `code` | |
|---|---|---|
| `FileNotFoundError` | `file_not_found` | only from `get` |
| `FileExistsError` | `file_exists` | from a `put` without `overwrite`, and only when the file is there |
| `RangeNotSatisfiableError` | `range_not_satisfiable` | the range begins at or after the end; `size` says where that is |
| `BadKeyError` | `bad_key` | also for `prefix` and `after` |
| `BadOptionError` | `bad_option` | |
| `BadSettingsError` | `bad_settings` | names the setting, never its value |
| `FileTooLargeError` | `file_too_large` | longer than this store takes; `limit` says how much that is |
| `StoreUnavailableError` | `store_unavailable` | `reason` has the system's short name for it, such as `ENOSPC` |
| `ReportFileError` | `report_file` | only from a copy |

If the source of a `put` fails, you get the source's own error.

## The local folder

`src/local/layout.ts` says how the files lie on disk. Each begins with 512 bytes that hold its type, so read them through the
store, or with `tail -c +513`. The file system must know hard links (a `put` without `overwrite` needs them); exFAT doesn't. What a
crash leaves behind lies in `tmp/` and is never listed. A write takes it away once it is a day old; a store looks for that at its
first write, and then once an hour at most.

**Listing:** each page reads all the names of the folder it is in, wherever it begins, because a file system gives them in no order.
Measured on a Mac's SSD, 100,000 files in one folder: 0.15 s a page, 100 pages in 15 s (Node 25; Bun 1.5.0: 12 s). Twice the files in one
folder take four times as long, so a million would take about 25 minutes (worked out, not run). Files spread over folders
(`invoices/0042/…`) cost less: a page reads only the folders it passes through.

What isn't the store's own below `files/` is in `passedOver`, a `.DS_Store` from the Finder too.

## S3

The stores differ only in their settings:

```ts
const keys = { accessKeyId: env.FILES_KEY_ID, secretAccessKey: env.FILES_SECRET };

const amazon = { backend: 's3', bucket: 'my-files', region: 'eu-central-1', ...keys };
const rustfs = { backend: 's3', bucket: 'files', region: 'us-east-1', endpoint: 'http://rustfs:9000', pathStyle: true, ...keys };
const seaweedfs = { backend: 's3', bucket: 'files', region: 'us-east-1', endpoint: 'http://seaweedfs:8333', pathStyle: true, ...keys };
```

`pathStyle: true` puts the bucket into the path (`host/bucket/key`), which a store without a name in the DNS for each bucket needs.

- **The key** should be for this one bucket, never the admin's. It needs `s3:ListBucket` on the bucket, and `s3:GetObject`,
  `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on what is in it. Without `s3:ListBucket`, Amazon answers 403 and
  not 404 for a file that isn't there, and you get a `StoreUnavailableError`.
- **Writing.** Up to 5 MB go in one request, more in parts of 5 MB, one after the other. S3 takes 10,000 parts, so a file has at most
  52,428,800,000 bytes (52 GB); past that, `put` throws `FileTooLargeError` and leaves nothing.
- **What a crash leaves** are the parts of an unfinished upload. No list shows them, but they take up room. Give the bucket a
  lifecycle rule with `AbortIncompleteMultipartUpload` (`DaysAfterInitiation: 1`). Both stores below accept that rule; whether they
  carry it out a day later is not tested.
- **Reading** goes in ranges of 2 MB, because Bun takes a whole answer into memory however slowly it is read. When a file is
  written over while somebody reads it, a reader who isn't in the last range gets a `StoreUnavailableError`, never a mix.
- **Refusing a taken key** is S3's `If-None-Match: *`, on the last request of an upload in parts too. `overwrite` leaves it out.
- **A lost answer.** When the request that makes a file fails, the adapter looks whether its own file is there, by an id it writes
  beside it (`x-amz-meta-write-id`). So a retry never takes its own file for somebody else's.
- **Waiting.** A request is tried three times, 20 seconds each, and given up after 60 seconds in all; putting parts together, after 5 minutes.
- **A slow line.** An upload has more time for its bytes, at 32 KB a second: 3 minutes for each try of a 5 MB part, 9 in all. **A line
  slower than that for one file can't upload large ones**, and files copied at once share the line (`--at-once 1`). The client can't tell
  a slow upload from one that stands still (on Bun it doesn't see the bytes go), so a store that hangs in the middle of a part is
  noticed only after that time.
- **Others' files** in the bucket are in a list's `passedOver` when no key could name them (`a b`, `folder/`).

What the stores do differently, as seen in RustFS 1.1.0 and SeaweedFS 4.59. The adapter does the same for all, and evens it out:

| | RustFS | SeaweedFS |
|---|---|---|
| A type of `application/octet-stream` | kept | replaced by what the key's ending suggests: `page.html` comes back as `text/html`. So the type is kept a second time (`x-amz-meta-file-type`). |
| A list's prefix that ends in a part `.` or `..`, such as `a/.` | refused (`InvalidArgument`), so the adapter asks another way | taken |
| A range behind the end (416) | doesn't say the file's size | says it |
| A new `a` where `a/b` is, or was | written | **can't**: it takes the folder for a file. You get a `StoreUnavailableError` that says "it calls the key taken, though no file is there". With `overwrite: true` it is written. Keys as above, one for each save, never meet this. |
| A bucket that isn't there | mostly 403 to a key for another bucket | 404 |

**Amazon itself is not tested**, only these two; nor is anything over https.

## From one store to another

```sh
npx pattern-stack-storage copy --from local.json --to s3.json --report copy.report
```

A settings file holds what `openStore` takes. Write a secret as `${NAME}`; it is read from the environment:

```json
{ "backend": "s3", "bucket": "files", "region": "us-east-1", "endpoint": "http://rustfs:9000", "pathStyle": true,
  "accessKeyId": "${FILES_KEY_ID}", "secretAccessKey": "${FILES_SECRET}" }
```

Every file is copied with its type, then read back from the target; its SHA-256, size and type must be those that left the source.
**Nothing is deleted, in either store.** Each file that isn't fine is a line on stdout, and the last line is the result:

| | | Exit code 0? |
|---|---|---|
| copied, there already | The same bytes and type are in the target. | yes |
| different | The target has another file under this key. It is left alone; `--overwrite` writes over it. | no |
| changed | Written over in the source during the run. The next run compares it. | no |
| failed | With what the store said. The other files go on. | no |
| passed over | The source holds it and it can't be copied: its name is no key here (`My invoice (1).pdf`), or the file is damaged. Every one is counted, and the first 20 on each page of 1000 files are named. | no |
| deleted | Deleted from the source during the run. | yes |
| only in the target | Not touched. | yes |

A store that is down, or a target that refuses 20 writes in a row, ends the run. So does a source without any file, which mostly
means wrong settings. Then, too, the exit code is 1; it is 2 when the command itself was given wrongly.

- **`--report <file>`** gets a line for each proved file: key, size, SHA-256, when. Run it again with the same file, and what is
  proved isn't read again as long as size and time are the same in both stores. After a crash or a kill, just run it again. Use one
  report for one run at a time.
- **What a report can't see:** S3 tells times by the second. A file in the target that somebody else writes over with as many bytes
  in the second after its copy passes for proved. A run without a report reads everything, and finds it.
- **Files passed over** stay behind until you take care of them: copy them with the store's own tools under a name that is a key, or
  delete them from the source. Even an empty `folder/` that a store's web page made, or a `.DS_Store`, counts; nobody else can know that it doesn't matter.
- **`--overwrite`** writes over a file whoever put it there. `--at-once <number>` is how many files pass at a time (8).

**To move an app without losing a write:**

1. Copy while the app runs. Nothing but the copy may write to the target.
2. Stop the app's writes.
3. Copy again with the same report, and with `--overwrite` if the app writes over its files. It must end with exit code 0.
4. Switch the app's settings to the new store, and let it write again.

What the app deleted between the two copies is still in the target, told as "only in the target". Keep the old store until you are
sure. A last run without `--report` compares every byte.

In code, for any two stores:

```ts
import { copyFiles } from '@pattern-stack/storage/copy';

const { ok, numbers, findings, stopped } = await copyFiles({ from, to, report: 'copy.report', onFinding: console.log });
```

`findings` keeps the first 1000 of each kind; `onFinding` hears every one, but of those passed over only the named ones.

## Over HTTP

Every file goes through the app; the browser never talks to the store. Two functions on the web's own `Request` and `Response`:

```ts
import { errorResponse, receiveFile, sendFile } from '@pattern-stack/storage/http';

app.get('/recordings/:id/sound', async (c) => {
  const recording = await recordings.forReader(c.var.user, c.req.param('id')); // The app decides who may, …
  if (!recording) return c.notFound();
  return sendFile(files, recording.fileKey, c.req.raw, { etag: recording.sha256, fileName: recording.title }); // … and which key.
});

app.put('/recordings/:id/sound', async (c) => {
  const recording = await recordings.forWriter(c.var.user, c.req.param('id'));
  if (!recording) return c.notFound();
  const fileKey = `recordings/${recording.id}/${crypto.randomUUID()}`;
  try {
    const { size, sha256, contentType } = await receiveFile(files, fileKey, c.req.raw, { maxSize: 500_000_000, allowedTypes: ['audio/*'] });
    // Only now, as in "Saving a file again". It answers the key it had before.
    const old = await recordings.setFile(recording.id, { fileKey, size, sha256, contentType });
    if (old) await deleteLater(old);
    return c.body(null, 204);
  } catch (error) {
    return errorResponse(error);
  }
});
```

**The app decides who may, before it calls them, and it chooses the key.** Neither looks at the request's address or takes a key out of
it. In the page, a file is sent as the body itself, not in a form: `fetch(url, { method: 'PUT', body: file })`.

`@pattern-stack/storage/http/node` has the same for Node's own request and response, as Express and Nest have them:
`sendFile(store, key, req, res, options)`, `receiveFile(store, key, req, options)` and `sendResponse(errorResponse(error), res)`.

### Sending

GET and HEAD; one range (`206`, `416`), with `If-Range`; `304` for `If-None-Match` and `If-Modified-Since`. For several ranges at once, the whole file.

| Option | |
|---|---|
| `etag` | What tells this content from any other: the SHA-256. Without it, only the date does, to the second. |
| `fileName` | The name to save it under, any letters. |
| `download` | Always save it, never show it. |
| `pages` | What becomes of HTML and SVG: see below. |
| `pagesMayLoadFrom` | The hosts such a page may load from. |
| `cacheControl` | `private, no-cache` when absent: only the reader's own browser keeps it, and asks each time. A part also gets `no-transform`, so that nothing on the way packs it. |
| `stalledAfter` | Milliseconds without taking anything after which the file is closed; 5 minutes. A player that was paused for longer asks for the rest by itself. |
| `onError` | Hears every error of the store, for the app's log, also one in the middle of a file. A reader who leaves is none. |

**What the browser shows:** the usual pictures, sound, video, plain text and PDF. Everything else is saved. A browser's own PDF viewer
keeps a PDF's scripts away from the address it came from (known, not tested here); an app that draws PDFs itself, with pdf.js, is not covered by that.

### Pages somebody sent

A page of HTML or SVG shown at the app's address could do there all that its reader can. So there are three ways, by `pages`:

- **`'download'`**, when the option is absent.
- **`'sandboxed'`**: it opens and its scripts run, by itself or in an `<iframe>`, but the browser shuts it into an origin of its own.
- **`'with-the-rights-of-this-address'`**: like a page of the app. Only for an address that has nothing else on it: no app, no cookies, no API.

`bun run test:browser` tries it out in Chrome and in macOS's WebKit. In the sandbox a page **can't** read the app's cookies, storage
or answers, reach the page around it, take the window elsewhere, send a form, or write to the app or to a host that isn't in
`pagesMayLoadFrom`, whether by `fetch`, a beacon, a socket, a picture, a frame, a worker of any kind or a window it opens.

What no header stops:

- **It can open an address, or go there itself:** a GET, with the reader's cookies, whose answer it can't read.
- **It can send what it holds to any host by WebRTC,** unseen, in both browsers. That is no request of the web: the reader's cookies don't go along.
- **In WebKit, a script from a host in `pagesMayLoadFrom` can ask for any address,** the app's too: a GET, unseen, with the reader's
  cookies (from an audio worklet). So name only hosts where strangers can't put scripts, and no CDN that carries whatever anybody publishes.

So:

- **A GET must change nothing** in the app.
- **What changes something refuses a request with `Sec-Fetch-Site: cross-site`,** and, when that header is missing, any `Origin` that isn't
  the app's own. `SameSite` cookies don't do it alone: WebKit sends even `Strict` ones along from a page in a frame. Over plain http on a
  private network browsers leave that header out (by the standard; not tested here).
- **A page can carry off what it holds,** and what the reader types into it. And it can look like anything, a sign-in form of the app too.
- **Never name the app's own address in `pagesMayLoadFrom`:** that gives the page the way to write to it back.
- **Nothing may replace the policy,** or the sandbox is gone and the page runs as one of the app. `sendFile` can't notice it.

**On Hono, a middleware that sets `Content-Security-Policy` can take the sandbox away from either side of the route:**

- *After* `next()` it writes over the policy of the file. Hono's own `secureHeaders({ contentSecurityPolicy })` does this.
- *Before* `next()` too, once anything has touched `c.res`, as `cors()` does: Hono then puts those headers over the ones of the route.

So set the app's policy after the route, and only where there is none; and leave `contentSecurityPolicy` out of `secureHeaders`:

```ts
app.use(async (c, next) => {
  await next();
  if (!c.res.headers.has('content-security-policy')) c.header('content-security-policy', "default-src 'self'");
});
```

What ordinary pages miss in the sandbox: `localStorage`, cookies and IndexedDB (they throw), files beside them at the app's address, frames of
other sites, **everything from a CDN whose host isn't named** (libraries, fonts, pictures), and **scripts and workers from a `data:` address**:
`<script src="data:…">` doesn't run, and some tools that make one file of a report write that. Scripts in the page itself or from
`blob:` do, and pictures, fonts, sound and styles may be `data:`. So a page with all it needs in it works, but for such scripts.

### Taking

- **`maxSize` is required.** What says that it is larger is refused before its first byte is read, the rest when the count passes it.
- **`allowedTypes`** (`image/png`, `audio/*`) compares what the sender *says*. That is a claim: nobody looks into the file. `image/*` takes SVG too.
- **Whole or not at all:** when the sender leaves, stalls (`stalledAfter`), or sends another number of bytes than it said, nothing is kept.
- **A taken key is refused** with a 409, as `put` refuses it. `overwrite: true` writes over the file, for a key that has to stay the same.
- **Who is refused hears it.** Browsers send a file to its end before they take an answer, so the rest is read and thrown away, for
  `stalledAfter` but at most 30 seconds. Then the connection is closed. `Bun.serve` doesn't let go of it: once it has answered, it takes
  and throws away what comes for as long as it comes. A limit on that belongs in the proxy in front.
- **Something may have read the body before,** such as the JSON parser Express and Nest run first. Then you get a `BadOptionError`; let the route pass it by.

### Errors

`sendFile` answers them itself; `receiveFile` throws them, and `errorResponse(error)` makes the answer: one plain sentence, without key,
address or reason. An error that isn't this package's is thrown on.

| | |
|---|---|
| 400 | the sender left (`SenderGoneError`) |
| 404 | `FileNotFoundError` |
| 408 | the sender stalled (`SenderStalledError`) |
| 409 | `FileExistsError` |
| 413 | `FileTooLargeError` |
| 415 | `TypeNotAllowedError`: also a form, or a packed body |
| 416 | `RangeNotSatisfiableError` |
| 500 | a key or an option no store takes: a mistake of the app |
| 503 | `StoreUnavailableError` |

### Slow readers and senders

Whoever is slow is waited for, and nothing piles up. The most memory a server took, over what it had, with a file of 200 MB in the local folder:

| | One reader at 10 MB/s | Ten who stopped | A fast sender, a slow store |
|---|---|---|---|
| Bun 1.5.0 | 4 MB | 7 MB | 10 MB |
| Node 20 | 6 MB | 8 MB | 11 MB |
| Bun 1.3.14 | 730 MB | 4,349 MB | 4,528 MB |

**That is why this package needs Bun 1.4.0.** An older one takes files in whole, both ways, and doesn't notice a reader who has left.

- **Bun drops the length** of a file it sends (`Content-Length`; seen up to 1.5.0), so a download shows no progress. Players don't mind: they
  ask for a range, whose answer says the size. `node:http` sends it.
- **The servers have limits of their own.** `Bun.serve` refuses bodies over 128 MB unless `maxRequestBodySize` says more, and **cuts off
  a sender who is silent for 10 seconds** unless `idleTimeout` says more: a phone that loses its connection for a moment loses its upload.
  `idleTimeout` is in seconds, 255 at most; `server.timeout(request, 0)` lifts it for one request, and then `stalledAfter` decides.
  Node ends a request that takes longer than 5 minutes to arrive (`server.requestTimeout`).
- **A reader who was gone before the file was open** leaves it open for 10 seconds at most, on a server that doesn't say so.

## Writing an adapter

1. Write a `StoreDriver` (`src/driver.ts`): `write`, `read`, `head`, `delete`, `list`. `createFileStore(driver)` makes the store. It
   checks keys and options, hashes, copies, and makes the streams. A driver takes only a `FileKey`, which only that check makes.
2. Throw the errors above. An error of the system with a `code` becomes a `StoreUnavailableError`; translate any other yourself,
   or its message goes to the caller as it is. In `list`, tell what you leave out with `passOver`; never drop it.
3. Add a row to `STORAGE_BACKENDS` (`src/backends.ts`) and import the adapter inside its `open`, so that only apps that use it load it.
4. Pass the contract:

```ts
import { test } from 'node:test'; // or any other runner
import { fileStoreContract } from '@pattern-stack/storage/testing';

for (const { name, run, slow } of fileStoreContract(() => ({ store, layOther }))) {
  test(name, { timeout: slow ? 300_000 : 60_000 }, run);
}
```

`layOther(name)` puts something into the store past the package, under a name that is no key, and answers how to take it away; without
it, nothing tests that the list tells of such files. The store needn't be empty: each case works under a prefix of its own and clears it.

## Tests

`bun run test` runs them on Bun, from `src`, and on Node, from the built `dist`. `contract-can-fail.test.ts` has a store with one
fault for each case of the contract, and asks that the case finds it, and that it passes without the fault. A new case needs a new fault.

`bun run test:stores` needs Docker, and fails without it. It starts RustFS and SeaweedFS, pinned, runs the contract and what is
S3's own against each on Bun and on Node, with a key for one bucket, copies between them, and takes the containers away.

`bun run test:browser` needs macOS, Chrome, `swiftc` and `ffmpeg`. It plays silence, muted, and opens no window. First it shows the
page without the loading policy and asks that its writes *do* reach the app; then as the package sends it, and asks that none does, and that
no more is left open than what is said above.
Then it jumps about in a sound of 1 GB and pauses it for longer than `stalledAfter`: it must play on, past all that the browser held.
