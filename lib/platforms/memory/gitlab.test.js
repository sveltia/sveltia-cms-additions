import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

import { storeUserTokens } from '../../core/provider-accounts.js';
import { GROUP_VISIBILITY_TIMEOUT } from '../../core/routes/settings.js';
import { replaceProviderAccount } from '../../core/store/provider-accounts.js';
import { github } from '../../git/github/index.js';
import { gitlab, HANDOUT_LIFETIME } from '../../git/gitlab/index.js';
import { ROTATION_INTERVAL } from '../../git/gitlab/rotation.js';
import { normalizeInstanceUrl } from '../../git/gitlab/routes.js';
import {
  FAKE_GITLAB_OTHER_URL,
  FAKE_GITLAB_URL,
  installFakeGitLab,
} from '../../test/fake-gitlab.js';
import {
  ADMIN_SECRET,
  createAdmin,
  createSite,
  createUser,
  env,
  getCode,
  getGitToken,
} from '../../test/memory-site.js';

/**
 * The core with the GitLab adapter, against a fake GitLab: the admin gives the service a token per
 * role, which everyone with the role shares, and which the service rotates whenever someone loses
 * access, and every week.
 * @import { SendRequest } from '../../test/memory-site.js';
 */

/**
 * Connect a site to the fake GitLab.
 * @param {SendRequest} send Function that sends a request.
 * @param {Record<string, any>} tokens Tokens and other changes to the request body.
 * @returns {Promise<Response>} Response.
 */
const connect = (send, tokens) =>
  send('POST', '/v1/setup/gitlab', {
    body: { url: FAKE_GITLAB_URL, project: 'acme/web/site', ...tokens },
    token: ADMIN_SECRET,
  });

afterEach(() => {
  vi.useRealTimers();
});

describe('normalizeInstanceUrl()', () => {
  test('defaults to GitLab.com, and keeps an HTTPS URL and its path', () => {
    expect(normalizeInstanceUrl(undefined)).toBe('https://gitlab.com');
    expect(normalizeInstanceUrl('https://example.com/gitlab/')).toBe('https://example.com/gitlab');
    expect(() => normalizeInstanceUrl('http://gitlab.example')).toThrow('https://');
  });
});

describe('the token rotation job', () => {
  test('goes once the site’s provider no longer keeps tokens', async () => {
    const { memory, db } = createSite({ gitProviders: [github, gitlab] });

    await memory.runJobs(env);
    await db
      .insertInto('scheduled_job')
      .values({ name: 'token_rotation', due_at: Date.now() - 1000, attempts: 0 })
      .execute();

    // GitHub, the default, doesn’t keep tokens
    await memory.runJobs(env);
    await expect(db.selectFrom('scheduled_job').selectAll().execute()).resolves.toEqual([]);
  });
});

describe('a site on GitLab', () => {
  const { memory, db, send, advanceAndRunJobs } = createSite({ gitProviders: [github, gitlab] });
  /** @type {ReturnType<typeof installFakeGitLab>} */
  let fake;
  /** @type {string} */
  let adminToken;
  /** @type {string} */
  let editorToken;
  /** @type {string} */
  let viewerToken;

  /**
   * Check whether a token still works on the fake GitLab.
   * @param {string} token Token.
   * @returns {boolean} Result.
   */
  const works = (token) => !!fake.state.tokens.get(token)?.active;

  beforeAll(async () => {
    fake = installFakeGitLab();
    adminToken = await createAdmin(send);
    editorToken = fake.addToken(11);
    // A project access token, which rotates itself with the project’s endpoint
    viewerToken = fake.addViewerProjectToken();
  });

  afterAll(() => {
    fake.restore();
  });

  test('refuses tokens that can’t be used', async () => {
    const codeOf = async (/** @type {Record<string, any>} */ tokens) =>
      getCode(await connect(send, tokens));

    expect(await codeOf({ editor_token: 'wrong', viewer_token: viewerToken })).toBe(
      'invalid_token',
    );
    expect(await codeOf({ editor_token: editorToken, viewer_token: editorToken })).toBe(
      'same_token',
    );
    // A Developer as the viewer, a Maintainer as the editor, and a token that can’t rotate itself
    expect(await codeOf({ editor_token: editorToken, viewer_token: fake.addToken(21) })).toBe(
      'token_can_write',
    );
    expect(await codeOf({ editor_token: fake.addToken(13), viewer_token: viewerToken })).toBe(
      'token_is_maintainer',
    );
    expect(
      await codeOf({
        editor_token: editorToken,
        viewer_token: fake.addToken(12, { scopes: ['read_api'] }),
      }),
    ).toBe('token_scope_missing');
    expect(await codeOf({ project: 'site', editor_token: 'a', viewer_token: 'b' })).toBe(
      'invalid_repository',
    );
    expect(await codeOf({ editor_token: editorToken, viewer_token: '' })).toBe('invalid_body');

    await expect((await send('GET', '/version')).json()).resolves.toMatchObject({
      git_host: 'github',
    });
  });

  test('connects, keeping the tokens encrypted', async () => {
    const response = await connect(send, { editor_token: editorToken, viewer_token: viewerToken });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      repository: 'acme/web/site',
      tokens: {
        editor: { username: 'project_42_bot_editor' },
        viewer: { username: 'project_42_bot_viewer' },
      },
      default_branch: 'main',
      // GitLab protects the default branch so only Maintainers can push to it by default
      default_branch_writable: false,
    });
    await expect((await send('GET', '/version')).json()).resolves.toMatchObject({
      git_host: 'gitlab',
    });

    const stored = await db
      .selectFrom('setting')
      .selectAll()
      .where('key', '=', 'gitlab_editor_token')
      .executeTakeFirstOrThrow();

    expect(stored.value).toBeNull();
    expect(stored.ciphertext).not.toContain(editorToken);
  });

  test('hands out the token of each role, for an hour at most', async () => {
    const editor = await createUser(send, adminToken, 'editor1', 'editor');
    const another = await createUser(send, adminToken, 'editor2', 'editor');
    const viewer = await createUser(send, adminToken, 'viewer1', 'viewer');
    const git = await getGitToken(send, editor.token);

    expect(git).toMatchObject({
      kind: 'installation',
      provider: 'gitlab',
      token: editorToken,
      repository: 'acme/web/site',
      permissions: { contents: 'write' },
    });
    expect(Date.parse(git.expires_at)).toBeLessThanOrEqual(Date.now() + HANDOUT_LIFETIME);
    // Everyone with the role shares it
    expect((await getGitToken(send, another.token)).token).toBe(editorToken);
    expect(await getGitToken(send, viewer.token)).toMatchObject({
      token: viewerToken,
      permissions: { contents: 'read' },
    });

    // Ending a session doesn’t rotate anything
    await send('POST', '/v1/auth/sign-out', { token: another.token });
    expect(works(editorToken)).toBe(true);
  });

  test('rotates every token once someone loses access', async () => {
    const user = await createUser(send, adminToken, 'leaver', 'editor');
    const held = (await getGitToken(send, user.token)).token;

    const disabled = await send('PATCH', `/v1/users/${user.id}`, {
      body: { disabled: true },
      token: adminToken,
    });

    expect(disabled.status).toBe(200);
    // What the user had no longer works, nor does the viewer token, which they might have had
    expect(works(held)).toBe(false);
    expect(works(viewerToken)).toBe(false);

    const admin = await getGitToken(send, adminToken);

    expect(admin.token).not.toBe(held);
    expect(works(admin.token)).toBe(true);
    // The project access token rotated itself with the project’s endpoint
    expect(fake.state.requests).toContain('POST /api/v4/projects/42/access_tokens/self/rotate');
    editorToken = admin.token;
  });

  test('rotates a token once at a time, so GitLab never sees an old one again', async () => {
    const [first, second] = await Promise.all([
      createUser(send, adminToken, 'first1', 'viewer'),
      createUser(send, adminToken, 'second1', 'viewer'),
    ]);

    await Promise.all(
      [first, second].map(({ id }) =>
        send('PATCH', `/v1/users/${id}`, { body: { disabled: true }, token: adminToken }),
      ),
    );

    // No family was revoked, which reusing a replaced token would have done
    expect(fake.state.revokedFamilies.size).toBe(0);
    editorToken = (await getGitToken(send, adminToken)).token;
    expect(works(editorToken)).toBe(true);
  });

  test('rotates with the token as last saved, whichever connection asks', async () => {
    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
    // Both made before either rotates, as by two requests at about the same time
    const first = /** @type {any} */ (await gitlab.connect(db, keys));
    const second = /** @type {any} */ (await gitlab.connect(db, keys));

    await first.rotateTokens(['editor']);
    await second.rotateTokens(['editor']);

    expect(fake.state.revokedFamilies.size).toBe(0);
    editorToken = (await getGitToken(send, adminToken)).token;
    expect(works(editorToken)).toBe(true);
  });

  test('keeps a rotation asked for while another is in progress', async () => {
    const { countPendingRotations, requestTokenRotation } =
      await import('../../core/stored-tokens.js');
    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));

    // Someone loses access while the first token is being rotated, without the keys, so their
    // request only waits for the jobs
    fake.state.whileRotating = async () => {
      await requestTokenRotation(db, undefined, gitlab, ['editor']);
    };

    await requestTokenRotation(db, keys, gitlab, ['viewer']);
    expect(await countPendingRotations(db)).toBeGreaterThan(0);

    // The jobs rotate again
    await memory.runJobs(env);
    await advanceAndRunJobs(2 * 60 * 1000);
    expect(await countPendingRotations(db)).toBe(0);
    editorToken = (await getGitToken(send, adminToken)).token;
    expect(works(editorToken)).toBe(true);
  });

  test('keeps the tokens an admin saves while a rotation is in flight', async () => {
    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
    const newEditorToken = fake.addToken(11);
    const newViewerToken = fake.addToken(12, { scopes: ['read_api', 'self_rotate'] });

    fake.state.whileRotating = async () => {
      const replaced = await send('PUT', '/v1/settings/gitlab', {
        body: {
          url: FAKE_GITLAB_URL,
          project: 'acme/web/site',
          editor_token: newEditorToken,
          viewer_token: newViewerToken,
        },
        token: adminToken,
      });

      expect(replaced.status).toBe(200);
    };

    await /** @type {any} */ (await gitlab.connect(db, keys)).rotateTokens(['editor']);

    editorToken = (await getGitToken(send, adminToken)).token;
    expect(editorToken).toBe(newEditorToken);
  });

  test('leaves the expiry to an instance that limits how long a token lasts', async () => {
    fake.state.expiryRefused = true;

    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));

    await /** @type {any} */ (await gitlab.connect(db, keys)).rotateTokens(['editor']);
    fake.state.expiryRefused = false;

    expect(works(editorToken)).toBe(false);
    editorToken = (await getGitToken(send, adminToken)).token;
    expect(works(editorToken)).toBe(true);
  });

  test('keeps trying to rotate the tokens while GitLab is down', async () => {
    const user = await createUser(send, adminToken, 'later', 'editor');

    fake.state.rotationFails = true;
    await send('PATCH', `/v1/users/${user.id}`, { body: { role: 'viewer' }, token: adminToken });
    expect(works(editorToken)).toBe(true);

    fake.state.rotationFails = false;
    await advanceAndRunJobs(2 * 60 * 1000);
    expect(works(editorToken)).toBe(false);
    editorToken = (await getGitToken(send, adminToken)).token;
  });

  test('rotates the tokens every week', async () => {
    const before = (await getGitToken(send, adminToken)).token;
    const { value } = await db
      .selectFrom('setting')
      .select('value')
      .where('key', '=', 'gitlab_connection')
      .executeTakeFirstOrThrow();
    const info = JSON.parse(value);
    const lastWeek = Date.now() - ROTATION_INTERVAL - 1000;

    // As if the tokens were last rotated over a week ago, and the run were due
    await db
      .updateTable('setting')
      .set({
        value: JSON.stringify({
          ...info,
          editor: { ...info.editor, rotatedAt: lastWeek },
          viewer: { ...info.viewer, rotatedAt: lastWeek },
        }),
      })
      .where('key', '=', 'gitlab_connection')
      .execute();
    await db
      .updateTable('scheduled_job')
      .set({ due_at: Date.now() - 1000 })
      .where('name', '=', 'token_rotation')
      .execute();
    await memory.runJobs(env);

    expect(works(before)).toBe(false);
    expect(works((await getGitToken(send, adminToken)).token)).toBe(true);
  });

  test('looks users up, and checks the members of a group the project is in', async () => {
    const created = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', gitlab: 'ada' },
      token: adminToken,
    });

    expect(created.status).toBe(201);

    // A sign-up rule needs a group the project is in, at any level
    const outside = await send('PATCH', '/v1/settings', {
      body: { sign_up_rules: [{ type: 'gitlab_group', org: 'other', role: 'viewer' }] },
      token: adminToken,
    });

    expect(await getCode(outside)).toBe('rule_group_not_connected');

    const saved = await send('PATCH', '/v1/settings', {
      body: { sign_up_rules: [{ type: 'gitlab_group', org: 'Acme', role: 'viewer' }] },
      token: adminToken,
    });

    expect(saved.status).toBe(200);
  });

  test('refuses a rule for a group whose members the token can’t see, unless it had it already', async () => {
    /**
     * Save the sign-up rules for some groups.
     * @param {string[]} groups Groups.
     * @returns {Promise<Response>} Response.
     */
    const saveRules = (groups) =>
      send('PATCH', '/v1/settings', {
        body: {
          sign_up_rules: groups.map((org) => ({ type: 'gitlab_group', org, role: 'viewer' })),
        },
        token: adminToken,
      });

    // A project access token can’t see the members of the project’s private groups: of two groups
    // added at once, the one it can’t see gets the rules refused
    expect((await saveRules([])).status).toBe(200);
    fake.state.hiddenGroups.add('acme/web');
    expect(await getCode(await saveRules(['acme', 'acme/web']))).toBe('rule_group_not_connected');
    expect(fake.state.requests).toContain('GET /api/v4/groups/acme/members');
    expect((await saveRules(['acme'])).status).toBe(200);

    // The rule saved before isn’t checked again, so other changes can still be saved
    fake.state.hiddenGroups.add('acme');
    expect((await saveRules(['acme'])).status).toBe(200);

    // …with a warning that nobody can sign up with it
    const settings = await (await send('GET', '/v1/settings', { token: adminToken })).json();

    expect(settings.limited_rule_groups).toEqual({ acme: 'none' });

    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
    const connection = /** @type {any} */ (await gitlab.connect(db, keys));

    await expect(connection.isGroupMember('acme', { id: '21', login: 'ada' })).resolves.toBeNull();

    // So is any while the connection can’t be read
    vi.spyOn(gitlab, 'connect').mockRejectedValueOnce(new Error('cannot decrypt'));
    expect((await saveRules(['acme', 'acme/web'])).status).toBe(200);
    expect((await saveRules(['acme'])).status).toBe(200);

    // A provider that stalls doesn’t hold the settings up: its answers are left out
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    vi.spyOn(gitlab, 'connect').mockResolvedValueOnce(
      /** @type {any} */ ({ getGroupVisibility: () => new Promise(() => {}) }),
    );

    let settled = false;
    const stalled = send('GET', '/v1/settings', { token: adminToken }).finally(() => {
      settled = true;
    });

    // The request sets its timer once it gets to the provider
    while (!settled) {
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(GROUP_VISIBILITY_TIMEOUT);
    }

    vi.useRealTimers();
    expect((await (await stalled).json()).limited_rule_groups).toEqual({});

    // A group GitLab can’t answer for is left to the check at sign-up
    fake.state.hiddenGroups.clear();
    fake.state.failingGroups.add('acme/web');
    expect((await saveRules(['acme', 'acme/web'])).status).toBe(200);
    fake.state.failingGroups.clear();
  });

  test('signs people in through the OAuth application, once there is one', async () => {
    const enable = () =>
      send('PATCH', '/v1/settings', {
        body: { sign_in_methods: { gitlab: true } },
        token: adminToken,
      });

    expect(await getCode(await enable())).toBe('provider_sign_in_unavailable');

    const keysState = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await keysState.getDataKeys(db, ADMIN_SECRET));
    const connection = /** @type {any} */ (await gitlab.connect(db, keys));

    expect(() => connection.signIn.getAuthorizeUrl({ redirectUri: 'x', state: 's' })).toThrow(
      'isn’t set up',
    );
    await expect(connection.isGroupMember('acme', { id: '21', login: 'ada' })).resolves.toBe(true);
    await expect(
      connection.isGroupMember('acme', { id: '12', login: 'project_42_bot_viewer' }),
    ).resolves.toBe(false);
    await expect(connection.isGroupMember('acme', { id: '999', login: 'nobody' })).resolves.toBe(
      false,
    );
  });

  test('leaves the OAuth application and the users’ own tokens behind on another instance', async () => {
    const { getDataKeys } = await import('../../core/crypto/data-key.js');
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
    const oauth = { client_id: 'oauth-app', client_secret: 'oauth-secret' };
    const connected = await connect(send, {
      editor_token: fake.addToken(11),
      viewer_token: fake.addViewerProjectToken(),
      oauth,
      replace: true,
    });

    expect((await connected.json()).oauth).toBe(true);

    // Someone who signed in with their own GitLab account
    const user = await createUser(send, adminToken, 'grace', 'editor');

    await replaceProviderAccount(db, {
      userId: user.id,
      provider: 'gitlab',
      externalId: '99',
      login: 'grace',
    });
    await storeUserTokens(db, keys, 'gitlab', user.id, {
      accessToken: 'oauth-grace',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshToken: 'refresh-grace',
      refreshTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });

    /**
     * Find the user’s link to their GitLab account.
     * @returns {Promise<any>} Link, if any.
     */
    const findLink = () =>
      db
        .selectFrom('provider_account')
        .where('user_id', '=', user.id)
        .selectAll()
        .executeTakeFirst();

    /**
     * Make the body of a request that saves the settings with new tokens.
     * @param {string} url URL of the instance.
     * @returns {Record<string, any>} Body.
     */
    const withNewTokens = (url) => ({
      url,
      project: 'acme/web/site',
      editor_token: fake.addToken(11),
      viewer_token: fake.addViewerProjectToken(),
    });

    // New tokens on the same instance keep the link
    const replaced = await send('PUT', '/v1/settings/gitlab', {
      body: withNewTokens(FAKE_GITLAB_URL),
      token: adminToken,
    });

    expect(replaced.status).toBe(200);
    expect((await findLink())?.external_id).toBe('99');
    fake.state.requests.length = 0;

    // An admin points the service at another instance, leaving the OAuth fields empty
    const moved = await send('PUT', '/v1/settings/gitlab', {
      body: withNewTokens(FAKE_GITLAB_OTHER_URL),
      token: adminToken,
    });

    expect(moved.status).toBe(200);
    // The OAuth application doesn’t follow, so its secret never reaches the new instance
    expect((await moved.json()).oauth).toBe(false);
    // The user’s own token is revoked where it came from, and nothing of it is sent to the new one
    expect(fake.state.requests).toContain('POST /oauth/revoke');
    expect(fake.state.revokedOAuth).toContain('oauth-grace');
    expect(fake.state.requests.filter((entry) => entry.includes('/oauth/'))).toEqual([
      'POST /oauth/revoke',
    ]);

    // And it’s forgotten, with the link to the account, whose numeric ID on the new instance belongs
    // to someone else, and its refresh token. The CMS account stays, for an admin to link again
    const tokens = await db
      .selectFrom('issued_token')
      .where('kind', '=', 'user')
      .selectAll()
      .execute();

    expect(tokens).toEqual([]);
    expect(await findLink()).toBeUndefined();
    expect(
      await db.selectFrom('user').where('id', '=', user.id).select('id').executeTakeFirst(),
    ).toBeDefined();

    // Moving back doesn’t bring the application back either
    const connection = /** @type {any} */ (await gitlab.connect(db, keys));

    expect(() => connection.signIn.getAuthorizeUrl({ redirectUri: 'x', state: 's' })).toThrow(
      'isn’t set up',
    );
  });
});
