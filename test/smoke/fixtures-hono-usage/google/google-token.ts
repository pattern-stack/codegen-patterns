// An access token for calling Google as one of your users. Run it inside a request of theirs, or in `runAs` in a job.
import { ConnectionBrokenError } from '@pattern-stack/codegen/runtime/subsystems/auth/core';
import type { composeApp } from './compose';

/** `null` means: send this person to `/auth/google/connect`. */
export async function googleToken(app: ReturnType<typeof composeApp>, userId: string) {
  const { connections } = app.system('connections');
  const connection = await connections.findByUserAndProvider(userId, 'google');
  if (!connection || connection.status !== 'active') return null;
  try {
    const { accessToken } = await app.system('googleProvider').auth.resolve(connection.id);
    // `scopes` is what they granted: look before you call an API.
    return { accessToken, scopes: connection.scopes ?? [] };
  } catch (error) {
    // Google took the refresh token back, or there is none: only the person can mend that.
    if (!(error instanceof ConnectionBrokenError)) throw error;
    await connections.markRequiresReauth(connection.id);
    return null;
  }
}
