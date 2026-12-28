import { createFileStore } from './create-file-store.ts';
import type { FileStore } from './file-store.ts';
import { connect, type S3Settings } from './s3/connection.ts';
import { s3Driver, S3_LIMITS, type S3Limits } from './s3/driver.ts';

export type { S3Settings } from './s3/connection.ts';
export type { S3Limits } from './s3/driver.ts';

/**
 * Files in a bucket of Amazon S3 or of anything that speaks its language. Loads `@aws-sdk/client-s3`, which the app
 * installs itself. It asks the store nothing yet: one that is down shows at the first call.
 *
 * `limits` is for tests, and for a store that takes other sizes; an app leaves it out.
 */
export async function s3Store(settings: S3Settings, limits: Partial<S3Limits> = {}): Promise<FileStore> {
  const all = { ...S3_LIMITS, ...limits };
  return createFileStore(s3Driver(await connect(settings, all.answerWithin), all));
}
