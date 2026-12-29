/**
 * The parity apps' sign-in (ACCESS-2b-2), one for both: an API key in a header, looked up in an entity whose rows are one
 * person's. Copied into each project's `src/`; the Nest app binds it as its `IUserContext`, the Hono app as its requester port.
 */
import type { RequesterContext } from './shared/base-classes/tenant-context';

export const KEY_HEADER = 'x-api-key';
/** A key the sign-in fails on, as one whose look-up can't be made (`requests.ts` sends it). */
const BROKEN_KEY = 'a key the sign-in fails on';

interface ApiKeyRow {
  readonly userId: string;
  readonly actsIn: string | null;
  readonly role: string | null;
  readonly forItsMaker: boolean;
}

/** Who a key says is asking, or null: nobody. */
export async function requesterOfKey(
  keys: { findByToken(token: string): Promise<ApiKeyRow | null> },
  token: string | undefined,
): Promise<RequesterContext | null> {
  if (token === BROKEN_KEY) throw new Error('the sign-in could not look this key up');
  const key = token === undefined ? null : await keys.findByToken(token);
  if (key === null) return null;
  return {
    ...(key.forItsMaker ? { userId: key.userId } : {}),
    ...(key.actsIn === null ? {} : { tenantId: key.actsIn }),
    roles: key.role === null ? [] : [key.role],
  };
}
