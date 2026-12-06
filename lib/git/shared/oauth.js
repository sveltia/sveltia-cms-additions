import { getErrorCode, ProviderError } from '../../core/git-provider.js';
import { HttpError } from '../../core/http/errors.js';

import { sendRequest } from './http.js';

/**
 * Signing in through the OAuth application an admin entered for a provider, e.g. GitLab or Gitea.
 * @import { GitProvider, ProviderSignIn, ProviderUser, UserTokens } from '../../core/git-provider.js';
 */

/**
 * Get the URL that asks the user to authorize an OAuth application.
 * @param {string} authorizeEndpoint URL of the provider’s authorization endpoint.
 * @param {object} args Arguments.
 * @param {string} args.clientId Application’s client ID.
 * @param {string} args.redirectUri Where the provider sends the user back to.
 * @param {string} args.state State, which comes back with the user.
 * @param {string} args.scope Scopes asked for.
 * @returns {string} URL.
 */
export const buildAuthorizeUrl = (authorizeEndpoint, { clientId, redirectUri, state, scope }) => {
  const url = new URL(authorizeEndpoint);

  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    state,
  }).toString();

  return url.toString();
};

/**
 * Get the error for a sign-in started without an OAuth application.
 * @param {GitProvider} provider Provider.
 * @returns {HttpError} Error.
 */
export const getNotSetUpError = (provider) =>
  new HttpError(
    409,
    getErrorCode(provider, 'provider_not_set_up'),
    `Signing in with ${provider.label} isn’t set up yet.`,
  );

/**
 * Get the error for tokens asked for after the OAuth application was removed. Its 401 makes the
 * service drop the refresh token, which can never be used again.
 * @param {GitProvider} provider Provider.
 * @returns {ProviderError} Error.
 */
export const getNoLongerSetUpError = (provider) =>
  new ProviderError(
    'provider_error',
    401,
    `Signing in with ${provider.label} is no longer set up.`,
  );

/**
 * Read the response of a provider’s OAuth token endpoint.
 * @param {Response} response Response.
 * @param {object} options Options.
 * @param {string} options.label Name of the provider, for the error message, e.g. `GitLab`.
 * @param {number} options.defaultLifetime How long the access token lasts, in seconds, when the
 * response doesn’t say.
 * @returns {Promise<UserTokens>} Tokens.
 * @throws {ProviderError} If the provider refused, with its status.
 */
const readTokenResponse = async (response, { label, defaultLifetime }) => {
  if (!response.ok) {
    throw new ProviderError(
      'provider_error',
      response.status,
      `${label} refused the authorization with ${response.status}.`,
    );
  }

  const result = await response.json();

  return {
    accessToken: result.access_token,
    expiresAt: new Date(
      Date.now() + (Number(result.expires_in) || defaultLifetime) * 1000,
    ).toISOString(),
    ...(result.refresh_token ? { refreshToken: result.refresh_token } : {}),
  };
};

/**
 * Request tokens from a provider’s OAuth token endpoint, with the OAuth application’s credentials.
 * @param {string} endpoint URL of the token endpoint.
 * @param {{ clientId: string | null, clientSecret: string | null }} client OAuth application.
 * @param {Record<string, string>} params Grant parameters.
 * @param {object} options Options.
 * @param {'form' | 'json'} options.encoding How the endpoint takes the parameters: as a form, as
 * GitLab’s does, or as JSON, as Gitea’s does.
 * @param {string} options.label Name of the provider, for the error message, e.g. `GitLab`.
 * @param {number} options.defaultLifetime How long the access token lasts, in seconds, when the
 * response doesn’t say.
 * @returns {Promise<UserTokens>} Tokens.
 * @throws {ProviderError} If the provider refused, with its status.
 */
export const requestOAuthTokens = async (
  endpoint,
  { clientId, clientSecret },
  params,
  { encoding, label, defaultLifetime },
) => {
  /** @type {Record<string, any>} */
  const credentials = { client_id: clientId, client_secret: clientSecret, ...params };
  const response = await sendRequest(endpoint, {
    method: 'POST',
    redirect: 'manual',
    ...(encoding === 'form' ? { form: credentials } : { body: credentials }),
  });

  return readTokenResponse(response, { label, defaultLifetime });
};

/**
 * Create the sign-in with a provider, through the OAuth application of the connection. The
 * connection is read on every call, so an application added or removed later is picked up.
 * @param {GitProvider} provider Provider.
 * @param {{ url: string, clientId: string | null, clientSecret: string | null }} config
 * Connection, with the URL of the instance, without a trailing slash.
 * @param {object} options Options.
 * @param {string} options.authorizePath Path of the authorization endpoint, e.g. `/oauth/authorize`.
 * @param {string} options.tokenPath Path of the token endpoint, e.g. `/oauth/token`.
 * @param {'form' | 'json'} options.encoding How the token endpoint takes the parameters.
 * @param {string} options.label Name of the provider, for the error message, e.g. `GitLab`.
 * @param {number} options.defaultLifetime How long the access token lasts, in seconds, when the
 * token endpoint doesn’t say.
 * @param {string} options.scope Scopes asked of the user.
 * @param {boolean} [options.requireClientSecret] Whether the authorization URL is only given out
 * once the application’s secret is set too, not only its ID.
 * @param {(accessToken: string) => Promise<ProviderUser>} options.getUser Function that gets the
 * user a token belongs to.
 * @param {(accessToken: string) => Promise<boolean>} options.revokeGrant Function that revokes the
 * user’s authorization, with one of their tokens.
 * @returns {ProviderSignIn} Sign-in.
 */
export const createOAuthSignIn = (
  provider,
  config,
  {
    authorizePath,
    tokenPath,
    encoding,
    label,
    defaultLifetime,
    scope,
    requireClientSecret = false,
    getUser,
    revokeGrant,
  },
) => {
  const { url } = config;

  /**
   * Request tokens from the token endpoint.
   * @param {Record<string, string>} params Grant parameters.
   * @returns {Promise<UserTokens>} Tokens.
   * @throws {ProviderError} If the provider refuses, with its status; with a 401 if there’s no
   * OAuth application, so a refresh token is dropped.
   */
  const requestTokens = async (params) => {
    if (!config.clientId || !config.clientSecret) {
      throw getNoLongerSetUpError(provider);
    }

    return requestOAuthTokens(`${url}${tokenPath}`, config, params, {
      encoding,
      label,
      defaultLifetime,
    });
  };

  return {
    /**
     * Get the URL that asks the user to authorize the OAuth application.
     * @param {{ redirectUri: string, state: string }} args Arguments.
     * @returns {string} URL.
     * @throws {HttpError} If there’s no OAuth application.
     */
    getAuthorizeUrl: ({ redirectUri, state }) => {
      if (!config.clientId || (requireClientSecret && !config.clientSecret)) {
        throw getNotSetUpError(provider);
      }

      return buildAuthorizeUrl(`${url}${authorizePath}`, {
        clientId: config.clientId,
        redirectUri,
        state,
        scope,
      });
    },
    /**
     * Exchange the code the provider sent back for the user’s tokens.
     * @param {{ code: string, redirectUri: string }} args Arguments.
     * @returns {Promise<UserTokens>} Tokens.
     */
    exchangeCode: ({ code, redirectUri }) =>
      requestTokens({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    getUser,
    /**
     * Get new tokens.
     * @param {string} refreshToken Refresh token.
     * @returns {Promise<UserTokens>} Tokens.
     */
    refreshTokens: (refreshToken) =>
      requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    revokeGrant,
  };
};
