// @codegen-scaffold-once
// Yours: `entity new` writes this file once and leaves it alone after that.
import { GoogleStrategy } from '@app/integrations/providers/google/strategy';
import type { Settings } from '../../../generated/settings';
import type { ConnectionStore } from '../../../modules/connections/connection-store';

export interface GoogleProvider {
  auth: GoogleStrategy;
}

export function createGoogleProvider(settings: Settings['google'], connections: ConnectionStore): GoogleProvider {
  return {
    auth: new GoogleStrategy({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      connectionReader: connections.reader,
      tokenWriter: connections.tokenWriter,
    }),
  };
}
