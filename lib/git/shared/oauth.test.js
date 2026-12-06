import { describe, expect, test } from 'vitest';

import { createOAuthSignIn } from './oauth.js';

/**
 * @import { GitProvider } from '../../core/git-provider.js';
 */

const provider = /** @type {GitProvider} */ (
  /** @type {unknown} */ ({ id: 'test', label: 'Test' })
);

/**
 * Create a sign-in with an OAuth application whose secret is missing.
 * @param {boolean} [requireClientSecret] Whether the authorization URL needs the secret too.
 * @returns {ReturnType<typeof createOAuthSignIn>} Sign-in.
 */
const createWithoutSecret = (requireClientSecret) =>
  createOAuthSignIn(
    provider,
    { url: 'https://git.example', clientId: 'client', clientSecret: null },
    {
      authorizePath: '/oauth/authorize',
      tokenPath: '/oauth/token',
      encoding: 'form',
      label: 'Test',
      defaultLifetime: 60 * 60,
      scope: 'read_user',
      requireClientSecret,
      getUser: async () => ({ id: '1', login: 'ada', name: null }),
      revokeGrant: async () => true,
    },
  );

describe('createOAuthSignIn()', () => {
  test('gives out the authorization URL with only the client ID, by default', () => {
    const url = new URL(
      createWithoutSecret().getAuthorizeUrl({ redirectUri: 'https://cb.example', state: 's' }),
    );

    expect(url.origin + url.pathname).toBe('https://git.example/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client');
  });

  test('refuses the authorization URL without the secret when told to need it', () => {
    expect(() =>
      createWithoutSecret(true).getAuthorizeUrl({ redirectUri: 'https://cb.example', state: 's' }),
    ).toThrow('isn’t set up');
  });

  test('refuses tokens without the secret, so the refresh token is dropped', async () => {
    await expect(createWithoutSecret().refreshTokens('refresh')).rejects.toMatchObject({
      providerStatus: 401,
    });
  });
});
