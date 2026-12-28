import type { S3Client, S3ClientConfig } from '@aws-sdk/client-s3';
import { BadSettingsError, FileStoreError, StoreUnavailableError } from '../errors.ts';

export interface S3Settings {
  bucket: string;
  /** Amazon's name for the place. Other stores mostly take any; `us-east-1` is the usual one. */
  region: string;
  /** The store's address, such as `http://files.internal:9000`. Absent: Amazon. */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The bucket goes into the path (`host/bucket/key`), not before the host (`bucket.host/key`). `false` when absent. */
  pathStyle?: boolean;
}

export type Sdk = typeof import('@aws-sdk/client-s3');

/** The client, and what makes its requests. */
export interface Connection {
  sdk: Sdk;
  bucket: string;
  /** Runs one request, its retries included, and gives it up after `within` milliseconds. */
  ask<T>(work: (client: S3Client, options: { abortSignal: AbortSignal; requestTimeout: number }) => Promise<T>, within: number): Promise<T>;
}

export const TRIES = 3;
/** An open file holds a connection for as long as its reader takes. The client's own 50 would let slow readers stop all others. */
const MAX_CONNECTIONS = 500;
export const TOO_LATE = 'it did not answer in time';

export async function connect(settings: S3Settings, answerWithin: number): Promise<Connection> {
  const { bucket, region, accessKeyId, secretAccessKey, pathStyle = false } = settings;
  const agent = { maxSockets: MAX_CONNECTIONS };
  const config: S3ClientConfig = {
    region,
    ...(settings.endpoint === undefined ? {} : { endpoint: checkEndpoint(settings.endpoint) }),
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: pathStyle,
    maxAttempts: TRIES,
    // The newer checksums are unknown to older stores. Nothing is lost: every body goes out as bytes, so its SHA-256 is
    // part of the signature and the store refuses other ones.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    // It would open a connection of its own for each part, and wait six seconds in front of a store that doesn't know it.
    expectContinueHeader: false,
    requestHandler: {
      connectionTimeout: Math.min(5000, answerWithin / TRIES),
      requestTimeout: answerWithin / TRIES,
      throwOnRequestTimeout: true,
      httpAgent: agent,
      httpsAgent: agent,
    },
  };
  const sdk = await loadSdk();
  const client = new sdk.S3Client(config);
  return {
    sdk,
    bucket,
    async ask(work, within) {
      const giveUp = new AbortController();
      const timer = setTimeout(() => giveUp.abort(), within);
      try {
        return await work(client, { abortSignal: giveUp.signal, requestTimeout: within / TRIES });
      } catch (error) {
        throw giveUp.signal.aborted ? new StoreUnavailableError(TOO_LATE) : error;
      } finally {
        // Also when it answered: the signal would otherwise cut off a file that is still being read.
        clearTimeout(timer);
      }
    },
  };
}

async function loadSdk(): Promise<Sdk> {
  try {
    return await import('@aws-sdk/client-s3');
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    const missing = code === 'ERR_MODULE_NOT_FOUND' && String(message).includes('@aws-sdk/client-s3');
    if (!missing) throw error;
    throw new BadSettingsError("The 's3' store needs the package '@aws-sdk/client-s3', which is not installed. Add it to your app.");
  }
}

function checkEndpoint(endpoint: string): string {
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  const plain = url && /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  if (!plain) {
    throw new BadSettingsError("The 's3' store's 'endpoint' reads like 'https://files.example.com:9000', without a user or a password.");
  }
  return endpoint;
}

/** What the store refused with, if it answered at all. */
export function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

export const nameOf = (error: unknown): string => (error instanceof Error ? error.name : '');

/**
 * What goes out for whatever the client threw. Its messages hold addresses, buckets and key ids, so of an error only its
 * short name goes on: the system's (`ECONNREFUSED`), or the store's (`AccessDenied`).
 */
export function withoutSecrets(error: unknown): FileStoreError {
  if (error instanceof FileStoreError) return error;
  const { code } = (error ?? {}) as { code?: unknown };
  const short = (text: unknown): text is string => typeof text === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,60}$/.test(text);
  const name = nameOf(error);
  const status = statusOf(error);
  if (name === 'TimeoutError') return new StoreUnavailableError(TOO_LATE);
  if (short(code)) return new StoreUnavailableError(code);
  // An answer to HEAD has no body, so the client knows no name for it.
  if (short(name) && !['Error', 'Unknown', 'UnknownError'].includes(name)) return new StoreUnavailableError(name);
  return new StoreUnavailableError(status === undefined ? 'an unknown error' : `HTTP ${status}`);
}
