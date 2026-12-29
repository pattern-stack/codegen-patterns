// Google sign-in for one account: the consent page, the exchange of the code, and the refresh.
import {
  OAuth2RefreshStrategy,
  type AuthCredentials,
  type ExchangedTokens,
  type OAuth2RefreshStrategyOptions,
  type ParsedRefreshResponse,
} from '@pattern-stack/codegen/runtime/subsystems/auth/core';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** What Google is asked for. `openid` says which account it is. Keep `auth.scopes` in google.yaml the same. */
export const GOOGLE_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
];

/** google.yaml has to name a client class. A mail and calendar provider has no shared client, so it is empty. */
export class GoogleClient {}

export interface GoogleStrategyOptions extends OAuth2RefreshStrategyOptions {
  clientId: string;
  clientSecret: string;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  id_token?: string;
}

export class GoogleStrategy extends OAuth2RefreshStrategy {
  protected readonly provider = 'google';
  protected readonly defaultExpiresInSec = 3600;

  constructor(private readonly options: GoogleStrategyOptions) {
    super(options);
  }

  buildAuthorizeUrl({ state, redirectUri }: { state: string; redirectUri: string }): string {
    const url = new URL(AUTHORIZE_URL);
    url.search = String(
      new URLSearchParams({
        response_type: 'code',
        client_id: this.options.clientId,
        redirect_uri: redirectUri,
        state,
        scope: GOOGLE_SCOPES.join(' '),
        // A refresh token, so the app can read while the person is away.
        access_type: 'offline',
        // `consent`: ask every time, so a second connect gets a refresh token too. `select_account`: let them pick.
        prompt: 'consent select_account',
      }),
    );
    return url.href;
  }

  async exchangeCodeForTokens({ code, redirectUri }: { code: string; redirectUri: string }): Promise<ExchangedTokens> {
    const answered = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: String(
        new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, ...this.refreshBodyExtras() }),
      ),
    });
    if (!answered.ok) throw new Error(`Google refused the code: ${answered.status} ${await answered.text()}`);
    const tokens = (await answered.json()) as TokenResponse;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: new Date(this.now() + tokens.expires_in * 1000),
      externalAccountId: accountOf(tokens.id_token),
      // What the person granted, which can be less than what was asked.
      scope: tokens.scope.split(' '),
    };
  }

  protected tokenEndpoint(): string {
    return TOKEN_URL;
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

/** The account's `sub`: the id Google never changes or reuses. */
function accountOf(idToken: string | undefined): string {
  const payload = idToken?.split('.')[1];
  if (!payload) throw new Error('Google sent no id token: is `openid` among the scopes?');
  // The signature is not checked: this token came straight from Google's token endpoint over HTTPS, in the answer to a
  // request with the client secret, and Google says it can be trusted then. Check it if it ever comes another way.
  const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string };
  if (!sub) throw new Error('Google sent an id token with no `sub`');
  return sub;
}
