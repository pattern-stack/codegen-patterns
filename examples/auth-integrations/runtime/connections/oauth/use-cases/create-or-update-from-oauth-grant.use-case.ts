import type {
  IEncryptionKey,
  ConnectionGrantInput,
} from '@pattern-stack/codegen/runtime/subsystems/auth';
import { updateConnection, type ConnectionRows } from '../../connection-rows';
import type { Connection } from '../../connection.entity';

/**
 * Persists an OAuth2 grant from the authorize-code callback (initial
 * connect or re-connect). Upserts on `(user_id, provider)`:
 *
 *   - existing row → re-encrypt + persist tokens, status → 'active'
 *   - missing row  → insert a new row in 'active' status
 *
 * The input shape is exactly `ConnectionGrantInput` from the auth
 * subsystem so `ConnectionGrantSinkAdapter` can be a pass-through —
 * the port and use case share the same boundary type. Encryption is
 * applied here (inside the use case) before ciphertexts hit the row.
 *
 * Re-connect semantics: a grant without a `refreshToken` keeps the stored one only if it is the same outside account.
 * A provider often leaves the refresh token out when the same account approves again. A person who picks another account
 * must not keep the first one's: the row would hold the new account's access token, and after the next refresh the app
 * would read the old account again. So it is dropped, and the next refresh says the person must reconnect. When either
 * grant names no `externalAccountId`, nothing says the accounts differ, and the token is kept.
 */
export class CreateOrUpdateFromOAuthGrantUseCase {
  constructor(
    private readonly connections: ConnectionRows,
    private readonly encryption: IEncryptionKey,
  ) {}

  async execute(input: ConnectionGrantInput): Promise<Connection> {
    const accessTokenEncrypted = await this.encryption.encrypt(input.accessToken);
    const refreshTokenEncrypted =
      input.refreshToken !== undefined
        ? await this.encryption.encrypt(input.refreshToken)
        : undefined;

    const existing = await this.connections.findByUserIdAndProvider(
      input.userId,
      input.provider,
    );

    const baseRow = {
      userId: input.userId,
      provider: input.provider,
      accessTokenEncrypted,
      expiresAt: input.expiresAt ?? null,
      externalAccountId: input.externalAccountId ?? null,
      scopes: input.scope ?? null,
      providerMetadata: input.providerMetadata ?? null,
      status: 'active' as const,
    };

    if (existing) {
      const otherAccount =
        existing.externalAccountId != null &&
        input.externalAccountId !== undefined &&
        existing.externalAccountId !== input.externalAccountId;
      const patch: Partial<Connection> = {
        ...baseRow,
        refreshTokenEncrypted:
          refreshTokenEncrypted ?? (otherAccount ? null : existing.refreshTokenEncrypted),
      };
      return updateConnection(this.connections, existing.id, patch);
    }

    return this.connections.create({
      ...baseRow,
      refreshTokenEncrypted: refreshTokenEncrypted ?? null,
    });
  }
}
