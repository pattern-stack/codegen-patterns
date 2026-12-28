// @codegen-scaffold-once
// The author's factory, filled in. Copied over the scaffold `entity new` writes.
import { AcmeMailStrategy } from '@app/integrations/providers/acme-mail/strategy';
import type { Settings } from '../../../generated/settings';
import type { ConnectionStore } from '../../../modules/connections/connection-store';

export interface AcmeMailProvider {
  auth: AcmeMailStrategy;
}

export function createAcmeMailProvider(settings: Settings['acmeMail'], connections: ConnectionStore): AcmeMailProvider {
  return {
    auth: new AcmeMailStrategy({
      clientId: settings.clientId,
      clientSecret: settings.clientSecret,
      baseUrl: settings.baseUrl,
      connectionReader: connections.reader,
      tokenWriter: connections.tokenWriter,
    }),
  };
}
