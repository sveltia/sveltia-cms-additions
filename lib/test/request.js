/**
 * What the requests of the tests share, on Node and on the Worker alike.
 */

/**
 * Build the options of a JSON request, as a client of the API sends it.
 * @param {string} method HTTP method.
 * @param {object} [options] Options.
 * @param {Record<string, any>} [options.body] JSON body.
 * @param {string} [options.token] Bearer token: a session token or the admin secret.
 * @param {string} [options.ip] Client IP address.
 * @param {string} [options.origin] Origin.
 * @returns {RequestInit} Request options.
 */
export const jsonRequestInit = (method, { body, token, ip = '198.51.100.1', origin } = {}) => ({
  method,
  headers: {
    'CF-Connecting-IP': ip,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(origin ? { Origin: origin } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
});
