import { exchangeOAuthCode, installFakeFetch, json, twoInstances } from './fake-fetch.js';

/**
 * A fake Gitea or Forgejo instance in place of `fetch`, at {@link FAKE_GITEA_URL}. It knows a few
 * users with passwords, one repository and who can access it, and the access tokens of each user.
 */

/**
 * URL of the fake instance.
 */
export const FAKE_GITEA_URL = 'https://git.example';

/**
 * URL of another instance with the same users and repository, e.g. one a site moves to. Its
 * requests are recorded with its origin, so they can be told from the first instance’s.
 */
export const FAKE_GITEA_OTHER_URL = 'https://git-other.example';

/**
 * A user of the fake instance.
 * @typedef {object} FakeGiteaUser
 * @property {number} id ID.
 * @property {string} login Username.
 * @property {string} password Password.
 * @property {string} [fullName] Display name.
 * @property {'admin' | 'write' | 'read'} [access] Access to the repository.
 */

/**
 * An access token of the fake instance.
 * @typedef {object} FakeGiteaToken
 * @property {number} id ID.
 * @property {string} name Name.
 * @property {string} sha1 Token.
 * @property {string} owner Username of the user it belongs to.
 * @property {string[]} scopes Scopes.
 * @property {{ owner: string, name: string }[] | undefined} repositories Repositories it’s limited
 * to, on Forgejo.
 * @property {string} created_at Creation date, as ISO 8601.
 */

/**
 * Install the fake instance.
 * @param {object} [args] Arguments.
 * @param {boolean} [args.forgejo] Whether it’s Forgejo, which can limit a token to repositories.
 * @returns {{ state: any, restore: () => void }} State and a function that removes it.
 */
export const installFakeGitea = ({ forgejo = false } = {}) => {
  const state = {
    forgejo,
    repository: { owner: 'acme', name: 'site', defaultBranch: 'main' },
    /** @type {Map<string, FakeGiteaUser>} */
    users: new Map(
      /** @type {FakeGiteaUser[]} */ ([
        { id: 11, login: 'cms-editor', password: 'editor-pass', access: 'write' },
        { id: 12, login: 'cms-viewer', password: 'viewer-pass', access: 'read' },
        { id: 21, login: 'ada', password: 'ada-pass', fullName: 'Ada Lovelace' },
      ]).map((user) => [user.login, user]),
    ),
    /** @type {FakeGiteaToken[]} */
    tokens: [],
    /** Members of the organization that owns the repository. */
    orgMembers: new Set(['ada', 'grace']),
    /** Members of the organization whose membership is public. */
    publicMembers: new Set(['ada']),
    /** OAuth codes the instance would send back, with the user who authorized the application. */
    oauthCodes: /** @type {Map<string, string>} */ (new Map()),
    /** OAuth access tokens, with the user they belong to. */
    oauthTokens: /** @type {Map<string, string>} */ (new Map()),
    /** Whether deleting a token fails, to simulate an outage. */
    deletionFails: false,
    /** Requests received, as `METHOD /path`. */
    requests: /** @type {string[]} */ ([]),
  };

  let nextTokenId = 1;

  /**
   * Find the user of a Basic `Authorization` header, if the password is right.
   * @param {string | null} header Header value.
   * @returns {FakeGiteaUser | undefined} User.
   */
  const getBasicUser = (header) => {
    if (!header?.startsWith('Basic ')) {
      return undefined;
    }

    const [login, password] = new TextDecoder()
      .decode(Uint8Array.fromBase64(header.slice(6)))
      .split(':');
    const user = state.users.get(login);

    return user?.password === password ? user : undefined;
  };

  /**
   * Find the user of an `Authorization` header: a password, an access token or an OAuth token.
   * @param {string | null} header Header value.
   * @returns {FakeGiteaUser | undefined} User.
   */
  const getUser = (header) => {
    if (header?.startsWith('Bearer ') || header?.startsWith('token ')) {
      const token = header.split(' ')[1];
      const login =
        state.oauthTokens.get(token) ?? state.tokens.find(({ sha1 }) => sha1 === token)?.owner;

      return login ? state.users.get(login) : undefined;
    }

    return getBasicUser(header);
  };

  /**
   * Answer a request.
   * @param {string} method Method.
   * @param {URL} url URL.
   * @param {Headers} headers Headers.
   * @param {any} body Parsed JSON body.
   * @returns {Response} Response.
   */
  const handle = (method, url, headers, body) => {
    const path = url.pathname;
    const auth = headers.get('authorization');
    const { owner, name } = state.repository;
    const tokensMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/tokens$/);
    const tokenMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/tokens\/([^/]+)$/);
    const memberMatch = path.match(/^\/api\/v1\/orgs\/([^/]+)\/(public_)?members\/([^/]+)$/);
    const userMatch = path.match(/^\/api\/v1\/users\/([^/]+)$/);
    const orgMatch = path.match(/^\/api\/v1\/orgs\/([^/]+)$/);

    if (method === 'GET' && path === '/api/v1/version') {
      return json({ version: forgejo ? '15.0.0+gitea-1.22.0' : '1.25.0' });
    }

    if (method === 'GET' && path === '/api/forgejo/v1/version') {
      return forgejo ? json({ version: '15.0.0' }) : new Response(null, { status: 404 });
    }

    if (method === 'POST' && path === '/login/oauth/access_token') {
      return exchangeOAuthCode(state, body, 3600);
    }

    if (method === 'GET' && path === '/api/v1/user') {
      const user = getUser(auth);

      return user
        ? json({ id: user.id, login: user.login, full_name: user.fullName ?? '' })
        : json({ message: 'user does not exist' }, 401);
    }

    if (method === 'GET' && path === `/api/v1/repos/${owner}/${name}`) {
      const user = getUser(auth);

      if (!user?.access) {
        return json({ message: 'not found' }, 404);
      }

      return json({
        default_branch: state.repository.defaultBranch,
        permissions: {
          admin: user.access === 'admin',
          push: user.access !== 'read',
          pull: true,
        },
      });
    }

    if (tokensMatch) {
      const login = decodeURIComponent(tokensMatch[1]);
      const user = getBasicUser(auth);

      // Only a password can manage tokens, and only the user’s own
      if (!user || user.login !== login) {
        return json({ message: 'auth required' }, 401);
      }

      if (method === 'POST') {
        /** @type {FakeGiteaToken} */
        const token = {
          id: nextTokenId,
          name: body.name,
          sha1: `gitea-token-${nextTokenId}`,
          owner: login,
          scopes: body.scopes,
          repositories: body.repositories,
          created_at: new Date().toISOString(),
        };

        nextTokenId += 1;
        state.tokens.push(token);

        return json(
          {
            id: token.id,
            name: token.name,
            sha1: token.sha1,
            scopes: token.scopes,
            token_last_eight: token.sha1.slice(-8),
          },
          201,
        );
      }

      const page = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 30);

      return json(
        state.tokens
          .filter((token) => token.owner === login)
          .slice((page - 1) * limit, page * limit)
          .map(({ id, name: tokenName, created_at: createdAt }) => ({
            id,
            name: tokenName,
            created_at: createdAt,
          })),
      );
    }

    if (method === 'DELETE' && tokenMatch) {
      const login = decodeURIComponent(tokenMatch[1]);
      const ref = decodeURIComponent(tokenMatch[2]);
      const user = getBasicUser(auth);

      if (!user || user.login !== login) {
        return json({ message: 'auth required' }, 401);
      }

      if (state.deletionFails) {
        return json({ message: 'unavailable' }, 503);
      }

      const index = state.tokens.findIndex(
        (token) => token.owner === login && (String(token.id) === ref || token.name === ref),
      );

      if (index === -1) {
        return json({ message: 'not found' }, 404);
      }

      state.tokens.splice(index, 1);

      return new Response(null, { status: 204 });
    }

    if (method === 'GET' && memberMatch) {
      const requester = getUser(auth);
      const [, org, publicOnly, member] = memberMatch;
      const login = decodeURIComponent(member);

      if (!requester) {
        return json({ message: 'auth required' }, 401);
      }

      // An organization the instance doesn’t have
      if (org !== owner) {
        return json({ message: 'Not Found' }, 404);
      }

      // Someone outside the organization asking about themselves isn’t found, as on the instance
      if (!publicOnly && !state.orgMembers.has(requester.login) && login === requester.login) {
        return json({ message: 'Not Found' }, 404);
      }

      // Someone outside the organization is sent to the public members, as the instance does
      if (!publicOnly && !state.orgMembers.has(requester.login)) {
        return new Response(null, {
          status: 303,
          headers: { Location: `/api/v1/orgs/${org}/public_members/${member}` },
        });
      }

      const members = publicOnly ? state.publicMembers : state.orgMembers;

      return new Response(null, { status: org === owner && members.has(login) ? 204 : 404 });
    }

    if (method === 'GET' && orgMatch) {
      return decodeURIComponent(orgMatch[1]) === owner
        ? json({ username: owner, visibility: 'public' })
        : json({ message: 'Not Found' }, 404);
    }

    if (method === 'GET' && userMatch) {
      const user = state.users.get(decodeURIComponent(userMatch[1]));

      return user ? json({ id: user.id, login: user.login }) : json({ message: 'not found' }, 404);
    }

    return json({ message: `No fake for ${method} ${path}` }, 501);
  };

  const restore = installFakeFetch({
    ...twoInstances(FAKE_GITEA_URL, FAKE_GITEA_OTHER_URL),
    received: state.requests,
    /**
     * Answer a request.
     * @param {Request} request Request.
     * @param {URL} url URL.
     * @param {any} body Parsed body.
     * @returns {Response} Response.
     */
    handle: (request, url, body) => handle(request.method, url, request.headers, body),
  });

  return { state, restore };
};
