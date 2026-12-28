// The strategy of the provider nobody connects: it resolves a token and has no consent page and no code to exchange.
// Copied to `src/integrations/providers/acme-robot/strategy.ts`.
import type { AuthCredentials, IAuthStrategy } from '../../../shared/subsystems/auth/core';

export class AcmeRobotStrategy implements IAuthStrategy {
  async resolve(): Promise<AuthCredentials> {
    return { accessToken: 'made-up-robot-token' };
  }
}
