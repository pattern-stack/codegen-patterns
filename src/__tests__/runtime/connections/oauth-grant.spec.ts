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

describe('two connects of one person that finish together', () => {
  const encryption = { encrypt: async (value: string) => `sealed:${value}`, decrypt: async (value: string) => value };
  const grant = (accessToken: string, refreshToken?: string) => ({ userId: 'u1', provider: 'acme-mail', accessToken, refreshToken });

  /** Rows with the table's unique on the pair: a second insert is refused as Postgres refuses it. */
  function table() {
    const stored: Row[] = [];
    const found = () => stored.find((row) => row.userId === 'u1' && row.provider === 'acme-mail') ?? null;
    const rows = {
      findByUserIdAndProvider: async () => found(),
      update: async (_id: string, patch: Row) => Object.assign(found()!, patch),
      create: async (input: Row) => {
        if (found() !== null) throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        stored.push({ id: `c${stored.length + 1}`, ...input });
        return stored.at(-1)!;
      },
    };
    return { stored, use: new CreateOrUpdateFromOAuthGrantUseCase(rows as never, encryption), rows };
  }

  test('leave one row, with the tokens of the one that came last', async () => {
    const { stored, use } = table();
    const [first, second] = await Promise.all([use.execute(grant('a1', 'r1')), use.execute(grant('a2', 'r2'))]);
    expect(second.id).toBe(first.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ accessTokenEncrypted: 'sealed:a2', refreshTokenEncrypted: 'sealed:r2', status: 'active' });
  });

  test('an insert that fails for another reason is that failure', async () => {
    const { use, rows } = table();
    rows.create = async () => {
      throw new Error('the database is gone');
    };
    await expect(use.execute(grant('a1'))).rejects.toThrow('the database is gone');
  });
});
