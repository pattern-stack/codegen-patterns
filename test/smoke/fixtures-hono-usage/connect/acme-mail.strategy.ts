// The author's strategy for the made-up provider, written as a real app writes one: the consent page, the exchange of the
// code, and the refresh the runtime's template method drives. Copied to `src/integrations/providers/acme-mail/strategy.ts`.
import {
  OAuth2RefreshStrategy,
  type AuthCredentials,
  type ExchangedTokens,
  type OAuth2RefreshStrategyOptions,
  type ParsedRefreshResponse,
} from '../../../shared/subsystems/auth/core';

interface AcmeMailOptions extends OAuth2RefreshStrategyOptions {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  account_id?: string;
}

export class AcmeMailStrategy extends OAuth2RefreshStrategy {
  protected readonly provider = 'acme-mail';
  protected readonly defaultExpiresInSec = 3600;

  constructor(private readonly options: AcmeMailOptions) {
    super(options);
  }

  buildAuthorizeUrl({ state, redirectUri }: { state: string; redirectUri: string }): string {
    const url = new URL('/authorize', this.options.baseUrl);
    url.search = String(new URLSearchParams({ response_type: 'code', client_id: this.options.clientId, redirect_uri: redirectUri, state, scope: 'mail.read' }));
    return url.href;
  }

  async exchangeCodeForTokens({ code, redirectUri }: { code: string; redirectUri: string }): Promise<ExchangedTokens> {
    const answered = await this.fetchImpl(this.tokenEndpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: String(new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, ...this.refreshBodyExtras() })),
    });
    if (!answered.ok) throw new Error(`acme-mail refused the code: ${answered.status}`);
    const tokens = (await answered.json()) as TokenResponse;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: new Date(this.now() + tokens.expires_in * 1000),
      externalAccountId: tokens.account_id,
      scope: ['mail.read'],
    };
  }

  protected tokenEndpoint(): string {
    return new URL('/token', this.options.baseUrl).href;
  }

  protected refreshBodyExtras(): Record<string, string> {
    return { client_id: this.options.clientId, client_secret: this.options.clientSecret };
  }

  protected parseRefreshResponse(raw: unknown): ParsedRefreshResponse {
    const tokens = raw as TokenResponse;
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresInSec: tokens.expires_in };
  }

  protected buildCredentials(accessToken: string): AuthCredentials {
    return { accessToken };
  }
}
