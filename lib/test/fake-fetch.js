import { vi } from 'vitest';

/**
 * What the fake Git hosts share: a stand-in for `fetch` that answers the requests to their origins
 * and lets any other through, and the parts of their answers that are alike.
 */

/**
 * Answer with JSON.
 * @param {any} body Body, or `undefined` for none.
 * @param {number} [status] Status.
 * @returns {Response} Response.
 */
export const json = (body, status = 200) =>
  body === undefined ? new Response(null, { status }) : Response.json(body, { status });

/**
 * Parse the body of a request: JSON if its type says so, or else form data, as the core sends to an
 * OAuth endpoint.
 * @param {Request} request Request.
 * @returns {Promise<any>} Parsed body, or `undefined` if it’s empty.
 */
const parseBody = async (request) => {
  const text = await request.text();

  if (!text) {
    return undefined;
  }

  return request.headers.get('content-type')?.includes('json')
    ? JSON.parse(text)
    : Object.fromEntries(new URLSearchParams(text));
};

/**
 * Put a fake host in place of `fetch`. The requests it intercepts are recorded and answered by it,
 * with their body parsed; any other request goes to the real `fetch`.
 * @param {object} args Arguments.
 * @param {string[] | ((request: Request, url: URL) => boolean)} args.intercepts Origins the fake
 * host answers for, or a function that tells whether it answers a request.
 * @param {string[]} args.received List the requests are recorded in, as `METHOD /path`.
 * @param {(url: URL) => string} [args.label] Function that gives how the URL of a request is
 * recorded. Its path by default.
 * @param {(request: Request, url: URL, body: any) => Response | Promise<Response>} args.handle
 * Function that answers a request.
 * @returns {() => void} Function that puts the real `fetch` back.
 */
export const installFakeFetch = ({
  intercepts,
  received,
  label = (url) => url.pathname,
  handle,
}) => {
  const original = globalThis.fetch;

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (
      typeof intercepts === 'function'
        ? !intercepts(request, url)
        : !intercepts.includes(url.origin)
    ) {
      return original(input, init);
    }

    received.push(`${request.method} ${label(url)}`);

    return handle(request, url, await parseBody(request));
  });

  return () => {
    spy.mockRestore();
  };
};

/**
 * Options of {@link installFakeFetch} for a fake host with two instances: it answers for both
 * origins, and records the URL of a request with its origin, unless it’s the first instance’s.
 * @param {string} primary Origin of the first instance.
 * @param {string} other Origin of the other instance.
 * @returns {{ intercepts: string[], label: (url: URL) => string }} Options.
 */
export const twoInstances = (primary, other) => ({
  intercepts: [primary, other],
  /**
   * Record the URL of a request with its origin, unless it’s the first instance’s.
   * @param {URL} url URL.
   * @returns {string} What is recorded.
   */
  label: (url) => `${url.origin === primary ? '' : url.origin}${url.pathname}`,
});

/**
 * Exchange an OAuth code for an access token, as Gitea and GitLab do: the code works once, with
 * the application’s secret, and the token is the code’s user’s.
 * @param {{ oauthCodes: Map<string, any>, oauthTokens: Map<string, any> }} state Codes and tokens
 * of the fake host, with their users.
 * @param {Record<string, any>} body Body of the token request.
 * @param {number} expiresIn How long the token lasts, in seconds.
 * @returns {Response} Response.
 */
export const exchangeOAuthCode = (state, body, expiresIn) => {
  const user =
    body.grant_type === 'authorization_code' ? state.oauthCodes.get(body.code) : undefined;

  if (!user || body.client_secret !== 'oauth-secret') {
    return json({ error: 'invalid_grant' }, 400);
  }

  state.oauthCodes.delete(body.code);

  const accessToken = `oauth-${crypto.randomUUID()}`;

  state.oauthTokens.set(accessToken, user);

  return json({ access_token: accessToken, expires_in: expiresIn, refresh_token: 'refresh' });
};
