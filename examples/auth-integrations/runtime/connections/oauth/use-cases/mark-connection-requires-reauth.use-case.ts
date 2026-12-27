import type { ConnectionRows } from '../../connection-rows';
import type { Connection } from '../../connection.entity';

/**
 * Flips an connection's status to `requires_reauth`. Called when the
 * refresh path raises `ConnectionBrokenError` (refresh token rejected,
 * scopes revoked, etc.) — see `OAuth2RefreshStrategy` + `withAuthRetry`.
 *
 * Idempotent: calling on an already-broken row is a no-op write. An id the
 * caller can't read is `null`, and nothing is written.
 */
export class MarkConnectionRequiresReauthUseCase {
  constructor(private readonly connections: ConnectionRows) {}

  async execute(connectionId: string): Promise<Connection | null> {
    if (!(await this.connections.findById(connectionId))) return null;
    return this.connections.update(connectionId, {
      status: 'requires_reauth',
    });
  }
}
