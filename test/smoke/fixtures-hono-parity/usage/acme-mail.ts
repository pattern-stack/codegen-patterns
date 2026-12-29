/**
 * The parity apps' provider (AUTH-2), one file for both: a strategy that calls nobody. Its consent page is an address no
 * server answers, its tokens are made from the code, and it throws for the code `broken`. Copied into each project's `src/shared/`, where the YAML's `@shared/acme-mail` finds it.
 */
export class AcmeMailStrategy {
  buildAuthorizeUrl({ state, redirectUri }: { state: string; redirectUri: string }): string {
    const query = new URLSearchParams({ state, redirect_uri: redirectUri, response_type: 'code' });
    return `https://provider.example.test/authorize?${query}`;
  }

  async exchangeCodeForTokens({ code }: { code: string; redirectUri: string }) {
    if (code === 'broken') throw new Error('the provider could not exchange the code');
    return {
      accessToken: `access-for-${code}`,
      refreshToken: `refresh-for-${code}`,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      scope: ['mail.read'],
      externalAccountId: `account-of-${code}`,
    };
  }
}

export class AcmeMailClient {}
