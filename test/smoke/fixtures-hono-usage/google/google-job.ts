// A job over every connected Google account, for an app with households: one household at a time, running as it.
import { systemActor, withAllTenants } from '@pattern-stack/codegen/runtime/base-classes/tenant-context';
import type { composeApp } from './compose';
import { googleToken } from './google-token';

type App = ReturnType<typeof composeApp>;

export interface GoogleAccount {
  userId: string;
  accessToken: string;
  /** What the person granted. */
  scopes: string[];
}

/**
 * Runs `work` once for each account, as its household: what it reads and writes stays in that household. An account that fails
 * doesn't stop the others: they are all tried, and then it throws.
 */
export async function forEveryGoogleAccount(app: App, work: (account: GoogleAccount) => Promise<void>): Promise<void> {
  const access = app.system('access');
  const { workspace, membership } = app.module('identity').repositories;
  const households = await access.runAs(systemActor(null), () => withAllTenants(() => workspace.list()));
  const failed: unknown[] = [];
  for (const household of households) {
    await access.runAs(systemActor(household.id), async () => {
      const members = new Set((await membership.findByWorkspaceId(household.id)).map((member) => member.userId));
      const connections = await app.module('entities').repositories.connection.findByProviderAndStatus('google', 'active');
      for (const { userId } of connections) {
        // Somebody who left the household is still connected in it until you disconnect them: leave their account alone.
        if (!members.has(userId)) continue;
        try {
          const google = await googleToken(app, userId);
          if (google) await work({ userId, ...google });
        } catch (error) {
          failed.push(error);
        }
      }
    });
  }
  if (failed.length > 0) throw new AggregateError(failed, `${failed.length} Google account(s) failed`);
}

/** Saves the meetings you read from one account's calendar. Call it inside `forEveryGoogleAccount`. */
export async function saveMeetings(app: App, account: GoogleAccount, events: ReadonlyArray<{ id: string; title: string }>) {
  const meetings = app.module('work').repositories.meeting;
  for (const event of events) {
    // Two people at one meeting get the same event id from Google. The person in front keeps their rows apart: without
    // it, the second person's sync writes over the first person's row. Do the same for everything you save from Google.
    const externalId = `${account.userId}:${event.id}`;
    await meetings.integrationUpsertOne({ externalId, title: event.title, userId: account.userId }, 'google');
  }
}
