import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

import { getDataKeys } from '../../core/crypto/data-key.js';
import { replaceProviderAccount } from '../../core/store/provider-accounts.js';
import {
  BOT_SCOPES,
  forgejo,
  getTokenPrefix,
  gitea,
  HANDOUT_LIFETIME,
} from '../../git/gitea/index.js';
import { normalizeInstanceUrl } from '../../git/gitea/routes.js';
import { github } from '../../git/github/index.js';
import { FAKE_GITEA_OTHER_URL, FAKE_GITEA_URL, installFakeGitea } from '../../test/fake-gitea.js';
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
 * The core with the Gitea and Forgejo adapter, against a fake instance: the service mints a token
 * per session with the bot of the user’s role, and deletes it once it’s no longer handed out, as
 * these tokens don’t expire on their own.
 * @import { SendRequest } from '../../test/memory-site.js';
 */

/**
 * The bots’ credentials, as the fake instance knows them.
 */
const BOTS = {
  editor: { login: 'cms-editor', password: 'editor-pass' },
  viewer: { login: 'cms-viewer', password: 'viewer-pass' },
};

/**
 * Connect a site to the fake instance.
 * @param {SendRequest} send Function that sends a request.
 * @param {string} id Provider ID.
 * @param {Record<string, any>} [overrides] Changes to the request body.
 * @returns {Promise<Response>} Response.
 */
const connect = (send, id, overrides = {}) =>
  send('POST', `/v1/setup/${id}`, {
    body: { url: FAKE_GITEA_URL, repo: 'acme/site', ...BOTS, ...overrides },
    token: ADMIN_SECRET,
  });

afterEach(() => {
  vi.useRealTimers();
});

describe('normalizeInstanceUrl()', () => {
  test('keeps an HTTPS URL and its path, without a trailing slash', () => {
    expect(normalizeInstanceUrl('https://git.example/')).toBe('https://git.example');
    expect(normalizeInstanceUrl('https://example.com/git/?a=1#b')).toBe('https://example.com/git');
  });

  test('refuses anything else', () => {
    ['http://git.example', 'git.example', 'https://user:pass@git.example', 42].forEach((url) => {
      expect(() => normalizeInstanceUrl(url)).toThrow('https://');
    });
  });
});

describe('a site on Gitea', () => {
  const { memory, db, send, advanceAndRunJobs } = createSite({ gitProviders: [github, gitea] });
  /** @type {ReturnType<typeof installFakeGitea>} */
  let fake;
  /** @type {string} */
  let adminToken;
  /** @type {{ id: string, token: string }} */
  let editor;
  /** @type {{ id: string, token: string }} */
  let viewer;

  beforeAll(async () => {
    fake = installFakeGitea();
    adminToken = await createAdmin(send);
  });

  afterAll(() => {
    fake.restore();
  });

  test('refuses bots that can’t be used', async () => {
    const wrongPassword = await connect(send, 'gitea', {
      editor: { ...BOTS.editor, password: 'wrong' },
    });

    expect(wrongPassword.status).toBe(400);
    expect(await getCode(wrongPassword)).toBe('invalid_bot_credentials');

    expect(await getCode(await connect(send, 'gitea', { viewer: BOTS.editor }))).toBe('same_bot');
    expect(await getCode(await connect(send, 'gitea', { url: 'http://git.example' }))).toBe(
      'invalid_url',
    );
    expect(await getCode(await connect(send, 'gitea', { repo: '../user' }))).toBe(
      'invalid_repository',
    );

    // A viewer bot that can write, or an editor bot that can administer the repository
    fake.state.users.get('cms-viewer').access = 'write';
    expect(await getCode(await connect(send, 'gitea'))).toBe('bot_can_write');
    fake.state.users.get('cms-viewer').access = 'read';
    fake.state.users.get('cms-editor').access = 'admin';
    expect(await getCode(await connect(send, 'gitea'))).toBe('bot_is_admin');
    fake.state.users.get('cms-editor').access = 'write';

    // Nothing has been saved
    await expect((await send('GET', '/version')).json()).resolves.toMatchObject({
      git_host: 'github',
    });
  });

  test('connects, keeping the passwords encrypted', async () => {
    const response = await connect(send, 'gitea');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      repository: 'acme/site',
      repository_tokens: false,
      bots: { editor: 'cms-editor', viewer: 'cms-viewer' },
      default_branch: 'main',
    });
    await expect((await send('GET', '/version')).json()).resolves.toMatchObject({
      git_host: 'gitea',
      setup: { git_connection: true },
    });

    const password = await db
      .selectFrom('setting')
      .selectAll()
      .where('key', '=', 'gitea_editor_password')
      .executeTakeFirstOrThrow();

    expect(password.value).toBeNull();
    expect(password.ciphertext).not.toContain('editor-pass');

    // Connecting again takes `replace`
    expect(await getCode(await connect(send, 'gitea'))).toBe('provider_connection_exists');
  });

  test('mints a token per session with the bot of the user’s role, and reuses it', async () => {
    editor = await createUser(send, adminToken, 'editor1', 'editor');
    viewer = await createUser(send, adminToken, 'viewer1', 'viewer');

    const editorToken = await getGitToken(send, editor.token);

    expect(editorToken).toMatchObject({
      kind: 'installation',
      provider: 'gitea',
      repository: 'acme/site',
      permissions: { contents: 'write' },
    });

    const minted = fake.state.tokens.find(({ sha1 }) => sha1 === editorToken.token);

    expect(minted).toMatchObject({ owner: 'cms-editor', scopes: BOT_SCOPES.editor });
    expect(minted.repositories).toBeUndefined();
    expect(minted.name.startsWith('sveltia-cms-additions-')).toBe(true);

    expect((await getGitToken(send, editor.token)).token).toBe(editorToken.token);

    const viewerToken = await getGitToken(send, viewer.token);

    expect(viewerToken.permissions).toEqual({ contents: 'read' });
    expect(fake.state.tokens.find(({ sha1 }) => sha1 === viewerToken.token)).toMatchObject({
      owner: 'cms-viewer',
      scopes: BOT_SCOPES.viewer,
    });
  });

  test('deletes a token once it’s no longer handed out', async () => {
    const { token: before, expires_at: expiresAt } = await getGitToken(send, editor.token);

    // The run that deletes it is due by the time it stops being handed out
    const job = await db
      .selectFrom('scheduled_job')
      .select('due_at')
      .where('name', '=', 'token_revocation')
      .executeTakeFirstOrThrow();

    expect(Number(job.due_at)).toBeLessThanOrEqual(Date.parse(expiresAt));

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + HANDOUT_LIFETIME + 1000);

    // Long after the run that would have deleted it was due, as when it was missed
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);

    const after = (await getGitToken(send, editor.token)).token;

    expect(after).not.toBe(before);

    // The token it replaces is deleted within a minute, not when the new one stops being handed out
    const { due_at: dueAt } = await db
      .selectFrom('scheduled_job')
      .select('due_at')
      .where('name', '=', 'token_revocation')
      .executeTakeFirstOrThrow();

    expect(Number(dueAt)).toBeLessThanOrEqual(Date.now() + 60 * 1000);
    vi.setSystemTime(Number(dueAt));
    await memory.runJobs(env);

    const remaining = fake.state.tokens.map(({ sha1 }) => sha1);

    expect(remaining).not.toContain(before);
    expect(remaining).toContain(after);
  });

  test('deletes a session’s token when it ends, and a user’s when they’re disabled', async () => {
    const editorToken = (await getGitToken(send, editor.token)).token;

    await send('POST', '/v1/auth/sign-out', { token: editor.token });
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).not.toContain(editorToken);

    // A token no longer handed out but not yet deleted is usable still, so it goes too
    const viewerToken = (await getGitToken(send, viewer.token)).token;

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + HANDOUT_LIFETIME + 1000);

    const disabled = await send('PATCH', `/v1/users/${viewer.id}`, {
      body: { disabled: true },
      token: adminToken,
    });

    expect(disabled.status).toBe(200);
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).not.toContain(viewerToken);
  });

  test('keeps trying to delete a token until the instance takes it', async () => {
    const user = await createUser(send, adminToken, 'retry', 'editor');
    const { token } = await getGitToken(send, user.token);

    fake.state.deletionFails = true;
    await send('POST', '/v1/auth/sign-out', { token: user.token });
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).toContain(token);

    // Long after it would have expired, had it been GitHub’s
    await advanceAndRunJobs(24 * 60 * 60 * 1000);
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).toContain(token);

    fake.state.deletionFails = false;
    await advanceAndRunJobs(60 * 60 * 1000);
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).not.toContain(token);
  });

  test('waits for the data key without running the jobs over and over', async () => {
    const user = await createUser(send, adminToken, 'locked', 'editor');
    const { token } = await getGitToken(send, user.token);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * HANDOUT_LIFETIME);

    // Without the admin secret, e.g. while it’s being replaced
    const next = await memory.runJobs({});

    expect(next).toBeGreaterThan(Date.now());
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).toContain(token);

    // Once it’s back, the token is deleted
    await advanceAndRunJobs(60 * 60 * 1000);
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).not.toContain(token);
  });

  test('deletes the site’s tokens it no longer knows of, e.g. after a re-key', async () => {
    const { value } = await db
      .selectFrom('setting')
      .select('value')
      .where('key', '=', 'site_id')
      .executeTakeFirstOrThrow();
    const prefix = getTokenPrefix(JSON.parse(value));
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    fake.state.tokens.push(
      { id: 901, name: `${prefix}lost`, sha1: 'lost', owner: 'cms-viewer', created_at: old },
      { id: 902, name: 'someone-else', sha1: 'other', owner: 'cms-viewer', created_at: old },
      {
        id: 903,
        name: `${prefix}minting`,
        sha1: 'minting',
        owner: 'cms-viewer',
        created_at: new Date().toISOString(),
      },
    );

    // Connecting again runs the revocations soon, with the sweep, even if a run is due later
    const later = Date.now() + 50 * 60 * 1000;

    await db
      .insertInto('scheduled_job')
      .values({ name: 'token_revocation', due_at: later, attempts: 0 })
      .onConflict((oc) => oc.column('name').doUpdateSet({ due_at: later }))
      .execute();
    expect((await connect(send, 'gitea', { replace: true })).status).toBe(200);

    const job = await db
      .selectFrom('scheduled_job')
      .select('due_at')
      .where('name', '=', 'token_revocation')
      .executeTakeFirstOrThrow();

    expect(Number(job.due_at)).toBeLessThanOrEqual(Date.now() + 60 * 1000);
    await advanceAndRunJobs(2 * 60 * 1000);

    const remaining = fake.state.tokens.map(({ sha1 }) => sha1);

    expect(remaining).not.toContain('lost');
    // Another site’s, and one being minted, not recorded yet
    expect(remaining).toContain('other');
    expect(remaining).toContain('minting');
  });

  test('keeps the OAuth application when the connection is replaced without it', async () => {
    await connect(send, 'gitea', {
      replace: true,
      oauth: { client_id: 'oauth-client', client_secret: 'oauth-secret' },
    });

    const replaced = await send('PUT', '/v1/settings/gitea', {
      body: { url: FAKE_GITEA_URL, repo: 'acme/site', ...BOTS },
      token: adminToken,
    });

    await expect(replaced.json()).resolves.toMatchObject({ status: 'ok', oauth: true });

    const removed = await send('PUT', '/v1/settings/gitea', {
      body: { url: FAKE_GITEA_URL, repo: 'acme/site', ...BOTS, oauth: null },
      token: adminToken,
    });

    await expect(removed.json()).resolves.toMatchObject({ status: 'ok', oauth: false });
  });

  test('leaves the OAuth application and the account links behind on another instance', async () => {
    await connect(send, 'gitea', {
      replace: true,
      oauth: { client_id: 'oauth-client', client_secret: 'oauth-secret' },
    });

    // Someone who signed in with their own account on the instance
    const user = await createUser(send, adminToken, 'mover', 'editor');

    await replaceProviderAccount(db, {
      userId: user.id,
      provider: 'gitea',
      externalId: '77',
      login: 'mover',
    });

    // An admin points the service at another instance with the same bots
    const moved = await send('PUT', '/v1/settings/gitea', {
      body: { url: FAKE_GITEA_OTHER_URL, repo: 'acme/site', ...BOTS },
      token: adminToken,
    });

    // The OAuth application doesn’t follow, and the link is gone, as ID 77 there is someone else.
    // The CMS account stays, for an admin to link again
    await expect(moved.json()).resolves.toMatchObject({ status: 'ok', oauth: false });
    expect(
      await db
        .selectFrom('provider_account')
        .where('user_id', '=', user.id)
        .selectAll()
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(
      await db.selectFrom('user').where('id', '=', user.id).select('id').executeTakeFirst(),
    ).toBeDefined();

    // Back to the first instance for the other tests
    const back = await send('PUT', '/v1/settings/gitea', {
      body: { url: FAKE_GITEA_URL, repo: 'acme/site', ...BOTS },
      token: adminToken,
    });

    expect(back.status).toBe(200);
  });

  test('swaps a bot for another only once its tokens are revoked', async () => {
    fake.state.users.set('cms-viewer2', {
      id: 13,
      login: 'cms-viewer2',
      password: 'viewer2-pass',
      access: 'read',
    });

    const user = await createUser(send, adminToken, 'swapper', 'viewer');
    const { token } = await getGitToken(send, user.token);
    const swap = () =>
      send('PUT', '/v1/settings/gitea', {
        body: {
          url: FAKE_GITEA_URL,
          repo: 'acme/site',
          ...BOTS,
          viewer: { login: 'cms-viewer2', password: 'viewer2-pass' },
        },
        token: adminToken,
      });

    fake.state.deletionFails = true;

    const refused = await swap();

    expect(refused.status).toBe(409);
    expect(await getCode(refused)).toBe('tokens_pending');

    // Once the instance takes the deletion, the old bot can go
    fake.state.deletionFails = false;
    await advanceAndRunJobs(60 * 60 * 1000);
    expect(fake.state.tokens.map(({ sha1 }) => sha1)).not.toContain(token);
    expect((await swap()).status).toBe(200);
    await expect(
      (await send('GET', '/v1/settings/gitea', { token: adminToken })).json(),
    ).resolves.toMatchObject({ bots: { viewer: 'cms-viewer2' } });
  });

  test('looks users up on the instance', async () => {
    const created = await send('POST', '/v1/users', {
      body: { username: 'ada', name: 'Ada', role: 'editor', gitea: 'ada' },
      token: adminToken,
    });

    expect(created.status).toBe(201);

    const unknown = await send('POST', '/v1/users', {
      body: { username: 'bob', name: 'Bob', role: 'editor', gitea: 'nobody' },
      token: adminToken,
    });

    expect(await getCode(unknown)).toBe('provider_user_not_found');
  });

  test('offers signing in with the instance only with an OAuth application', async () => {
    /**
     * Get the sign-in methods `/version` offers.
     * @returns {Promise<string[]>} Methods.
     */
    const getOffered = async () => (await (await send('GET', '/version')).json()).sign_in_methods;
    const enable = () =>
      send('PATCH', '/v1/settings', {
        body: { sign_in_methods: { gitea: true } },
        token: adminToken,
      });

    // The connection has no OAuth application yet
    const refused = await enable();

    expect(refused.status).toBe(409);
    expect(await getCode(refused)).toBe('provider_sign_in_unavailable');
    await expect(
      (await send('GET', '/v1/settings', { token: adminToken })).json(),
    ).resolves.toMatchObject({ sign_in_available: false });

    await connect(send, 'gitea', {
      replace: true,
      oauth: { client_id: 'oauth-client', client_secret: 'oauth-secret' },
    });
    expect((await enable()).status).toBe(200);
    expect(await getOffered()).toEqual(['password', 'gitea']);

    // Without it again, the method stays on but isn’t offered, as it can’t work, and saving it
    // along with the sign-up rules still works
    await connect(send, 'gitea', { replace: true, oauth: null });
    expect(await getOffered()).toEqual(['password']);
    expect((await enable()).status).toBe(200);

    // Turned off, it can’t be turned on again without an OAuth application
    await send('PATCH', '/v1/settings', {
      body: { sign_in_methods: { gitea: false } },
      token: adminToken,
    });
    expect((await enable()).status).toBe(409);
  });

  test('signs people in through the OAuth application, once there is one', async () => {
    const { keys } = /** @type {any} */ (await getDataKeys(db, ADMIN_SECRET));
    const withoutOAuth = /** @type {any} */ (await gitea.connect(db, keys));

    expect(() =>
      withoutOAuth.signIn.getAuthorizeUrl({ redirectUri: 'https://x', state: 's' }),
    ).toThrow('isn’t set up');
    // A refresh token can’t be used again, so the core drops it
    await expect(withoutOAuth.signIn.refreshTokens('refresh')).rejects.toMatchObject({
      providerStatus: 401,
    });
    await expect(
      withoutOAuth.signIn.exchangeCode({ code: 'code', redirectUri: 'https://x' }),
    ).rejects.toMatchObject({ providerStatus: 401 });

    await connect(send, 'gitea', {
      replace: true,
      oauth: { client_id: 'oauth-client', client_secret: 'oauth-secret' },
    });

    const connection = /** @type {any} */ (await gitea.connect(db, keys));
    const url = new URL(
      connection.signIn.getAuthorizeUrl({ redirectUri: 'https://cb.example', state: 'xyz' }),
    );

    expect(`${url.origin}${url.pathname}`).toBe(`${FAKE_GITEA_URL}/login/oauth/authorize`);
    expect(url.searchParams.get('client_id')).toBe('oauth-client');
    expect(url.searchParams.get('state')).toBe('xyz');

    fake.state.oauthCodes.set('code-1', 'ada');

    const tokens = await connection.signIn.exchangeCode({
      code: 'code-1',
      redirectUri: 'https://cb.example',
    });

    expect(tokens.refreshToken).toBe('refresh');
    await expect(connection.signIn.getUser(tokens.accessToken)).resolves.toEqual({
      id: '21',
      login: 'ada',
      name: 'Ada Lovelace',
    });
    await expect(
      connection.signIn.exchangeCode({ code: 'spent', redirectUri: 'https://cb.example' }),
    ).rejects.toMatchObject({ providerStatus: 400 });
    // A bot outside the organization sees the public members only
    await expect(connection.isGroupMember('acme', 'ada')).resolves.toBe(true);
    await expect(connection.isGroupMember('acme', 'grace')).resolves.toBe(false);
    await expect(connection.isGroupMember('acme', 'cms-viewer')).resolves.toBe(false);

    await expect(connection.getGroupVisibility('acme')).resolves.toBe('public');
    await expect(connection.getGroupVisibility('missing')).resolves.toBe('none');

    // A bot in the organization sees every member
    fake.state.orgMembers.add('cms-editor');
    await expect(connection.getGroupVisibility('acme')).resolves.toBe('all');
    await expect(connection.isGroupMember('acme', 'grace')).resolves.toBe(true);
    await expect(connection.isGroupMember('acme', 'cms-viewer')).resolves.toBe(false);
    fake.state.orgMembers.delete('cms-editor');
  });

  test('warns that a rule lets only public members in while the bot is outside the organization', async () => {
    const saved = await send('PATCH', '/v1/settings', {
      body: { sign_up_rules: [{ type: 'gitea_org', org: 'acme', role: 'viewer' }] },
      token: adminToken,
    });

    expect(saved.status).toBe(200);
    expect((await saved.json()).limited_rule_groups).toEqual({ acme: 'public' });

    // Once the bot belongs to the organization, it sees every member
    fake.state.orgMembers.add('cms-editor');

    const settings = await (await send('GET', '/v1/settings', { token: adminToken })).json();

    expect(settings.limited_rule_groups).toEqual({});
    fake.state.orgMembers.delete('cms-editor');

    await send('PATCH', '/v1/settings', { body: { sign_up_rules: [] }, token: adminToken });
  });
});

describe('a site on Forgejo', () => {
  const { send } = createSite({ gitProviders: [github, forgejo] });
  /** @type {ReturnType<typeof installFakeGitea>} */
  let fake;

  beforeAll(() => {
    fake = installFakeGitea({ forgejo: true });
  });

  afterAll(() => {
    fake.restore();
  });

  test('limits each token to the repository', async () => {
    const adminToken = await createAdmin(send);

    await expect((await connect(send, 'forgejo')).json()).resolves.toMatchObject({
      status: 'ok',
      repository_tokens: true,
    });

    const { git } = await (await send('GET', '/v1/auth/session', { token: adminToken })).json();

    expect(git.provider).toBe('forgejo');
    expect(fake.state.tokens.find(({ sha1 }) => sha1 === git.token)).toMatchObject({
      owner: 'cms-editor',
      repositories: [{ owner: 'acme', name: 'site' }],
    });
  });
});
