/**
 * The token a feed is opened with (SYNC-2, `docs/specs/SYNC-2.md`): signed by the mint, read by the gateway. It carries
 * the resolved rule, so the gateway needs to know nothing about entities or people.
 *
 * `jose` signs and verifies (web crypto: Node, Bun and edge workers). Nothing here writes its own.
 */
import { base64url, errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

import { UnauthorizedError } from '../errors';
import { signingSecretProblem } from './setting-checks';

const ISSUER = 'codegen-sync';
const ALGORITHM = 'HS256';
/** How long a token opens its feed. */
export const FEED_TOKEN_SECONDS = 30 * 60;

/**
 * What a token lets its holder read: the request parameters the gateway builds Electric's request from. Strict and with
 * nothing optional but `queryableColumns`, so a claim that is absent is an invalid token and never "no filter".
 */
const ShapeSchema = z.strictObject({
  table: z.string().min(1),
  /** The rule. Null, said out loud, when every row is the holder's to read. */
  where: z.string().min(1).nullable(),
  /** The values of the rule's `$1`, `$2`, … */
  params: z.record(z.string().regex(/^[1-9]\d*$/), z.string()),
  /** The SQL columns the feed carries. */
  columns: z.array(z.string().min(1)).min(1),
  /** The columns a subset may filter and sort by. Absent: the feed is read whole, and a subset is refused. */
  queryableColumns: z.array(z.string().min(1)).min(1).optional(),
});
export type SignedShape = z.infer<typeof ShapeSchema>;

export interface SignedToken {
  readonly token: string;
  readonly expiresAt: Date;
}

export interface FeedSigner {
  sign(feed: string, shape: SignedShape, now: Date): Promise<SignedToken>;
  /** A short name for some text, the same each time. Keyed, so nobody can test a guess of the text against it. */
  digest(text: string): Promise<string>;
}

export interface OpenedToken {
  readonly feed: string;
  readonly shape: SignedShape;
  readonly expiresAt: Date;
}

export interface FeedVerifier {
  /** The token's content, or {@link UnauthorizedError}: `token_expired` (ask for a new one) or `token_invalid`. */
  open(token: string, now: Date): Promise<OpenedToken>;
}

function keyBytes(secret: string): Uint8Array<ArrayBuffer> {
  const problem = signingSecretProblem(secret);
  if (problem !== null) throw new Error(`The secret that signs feed tokens: ${problem}.`);
  return new Uint8Array(new TextEncoder().encode(secret));
}

const seconds = (at: Date): number => Math.floor(at.getTime() / 1000);

/** Throws when the secret is too short to sign with. */
export function feedSigner(secret: string): FeedSigner {
  const key = keyBytes(secret);
  const mac = crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return {
    async sign(feed, shape, now) {
      const issued = seconds(now);
      const expires = issued + FEED_TOKEN_SECONDS;
      const token = await new SignJWT({ shape: ShapeSchema.parse(shape) })
        .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
        .setIssuer(ISSUER)
        .setSubject(feed)
        .setIssuedAt(issued)
        .setExpirationTime(expires)
        .sign(key);
      return { token, expiresAt: new Date(expires * 1000) };
    },
    async digest(text) {
      // The prefix keeps what is digested apart from what a token signs with the same secret.
      const signed = await crypto.subtle.sign('HMAC', await mac, new TextEncoder().encode(`digest\n${text}`));
      return base64url.encode(new Uint8Array(signed).subarray(0, 12));
    },
  };
}

/** What a refused token says. The holder is told only whether a new one would help. */
export const TOKEN_REFUSALS = {
  token_missing: "send the feed's token: Authorization: Bearer <token>",
  token_expired: 'the token has expired: ask for a new one',
  token_invalid: 'the token is not valid',
} as const;

export const tokenRefused = (code: keyof typeof TOKEN_REFUSALS): UnauthorizedError =>
  new UnauthorizedError(TOKEN_REFUSALS[code], { code });

/** Throws when the secret is too short to have signed anything. */
export function feedVerifier(secret: string): FeedVerifier {
  const key = keyBytes(secret);
  return {
    async open(token, now) {
      const verified = await jwtVerify(token, key, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        requiredClaims: ['sub', 'iat', 'exp'],
        currentDate: now,
      }).catch((error: unknown) => {
        // `jose` checks the signature first, so "expired" is only ever said of a token this secret signed.
        if (error instanceof errors.JWTExpired) throw tokenRefused('token_expired');
        if (error instanceof errors.JOSEError) throw tokenRefused('token_invalid');
        throw error;
      });
      const { sub, exp, shape } = verified.payload;
      const parsed = ShapeSchema.safeParse(shape);
      if (!parsed.success || !sub || exp === undefined) throw tokenRefused('token_invalid');
      return { feed: sub, shape: parsed.data, expiresAt: new Date(exp * 1000) };
    },
  };
}
