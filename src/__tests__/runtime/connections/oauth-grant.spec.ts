/**
 * The connections starter on a second connect: the stored refresh token stays only for the same outside account.
 */
import { describe, expect, test } from 'bun:test';
import { CreateOrUpdateFromOAuthGrantUseCase } from '../../../../examples/auth-integrations/runtime/connections/oauth/use-cases/create-or-update-from-oauth-grant.use-case';

type Row = Record<string, unknown>;

/** The one row a person has at the provider, and what a second grant leaves in it. */
async function secondGrant(first: { account?: string }, second: { account?: string; refreshToken?: string }): Promise<Row> {
  let row: Row = { id: 'c1', externalAccountId: first.account ?? null, refreshTokenEncrypted: 'sealed:first-refresh' };
  const rows = {
    findByUserIdAndProvider: async () => row,
    update: async (_id: string, patch: Row) => (row = { ...row, ...patch }),
    create: async () => {
      throw new Error('the row is there');
    },
  };
  const encryption = { encrypt: async (value: string) => `sealed:${value}`, decrypt: async (value: string) => value };
  await new CreateOrUpdateFromOAuthGrantUseCase(rows as never, encryption).execute({
    userId: 'u1',
    provider: 'acme-mail',
    accessToken: 'second-access',
    externalAccountId: second.account,
    refreshToken: second.refreshToken,
  });
  return row;
}

describe('a second connect without a refresh token', () => {
  test('keeps the stored one for the same account', async () => {
    expect((await secondGrant({ account: 'a' }, { account: 'a' })).refreshTokenEncrypted).toBe('sealed:first-refresh');
  });

  test("drops it for another account: it is the first one's", async () => {
    const row = await secondGrant({ account: 'a' }, { account: 'b' });
    expect(row.refreshTokenEncrypted).toBeNull();
    expect(row.accessTokenEncrypted).toBe('sealed:second-access');
    expect(row.externalAccountId).toBe('b');
  });

  test('keeps it when either grant names no account', async () => {
    expect((await secondGrant({}, { account: 'b' })).refreshTokenEncrypted).toBe('sealed:first-refresh');
    expect((await secondGrant({ account: 'a' }, {})).refreshTokenEncrypted).toBe('sealed:first-refresh');
  });
});

test('a new refresh token replaces the stored one', async () => {
  const row = await secondGrant({ account: 'a' }, { account: 'b', refreshToken: 'second-refresh' });
  expect(row.refreshTokenEncrypted).toBe('sealed:second-refresh');
});
