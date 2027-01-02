import { expect, vi } from 'vitest';

import { deleteProviderAccount, replaceProviderAccount } from '../core/store/provider-accounts.js';
import { insertRuleMember } from '../core/store/users.js';

import { installFakeGitHub } from './fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createPrehash,
  db,
  requestJson,
  resetState,
  signIn,
} from './helpers.js';

/**
 * A site with a sign-up rule for a GitHub organization, and members as if the rule had let them in,
 * who sign in with a password so a test needs no GitHub sign-in.
 */

export const ORIGIN = 'https://cms.example';

/**
 * Start something that asks GitHub about a membership, make a change while GitHub is being asked,
 * then let GitHub answer. The fake GitHub must be installed.
 * @template T
 * @param {() => Promise<T>} start Function that starts it, e.g. by sending a request.
 * @param {() => unknown} change Change.
 * @returns {Promise<T>} What was started.
 */
export const runWithChangeDuringCheck = async (start, change) => {
  const fetch = vi.mocked(globalThis.fetch);
  const answer = /** @type {typeof globalThis.fetch} */ (fetch.getMockImplementation());
  let asked = false;
  let changed = false;

  fetch.mockImplementation(async (input, init) => {
    if (String(input instanceof Request ? input.url : input).includes('/members/')) {
      asked = true;

      // Polled, as the request may not be answered from another request’s promise
      while (!changed) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
      }
    }

    return answer(input, init);
  });

  const pending = start();

  try {
    await vi.waitFor(() => expect(asked).toBe(true));
    await change();
  } finally {
    // Let GitHub answer even if the change failed, and wait, so nothing runs on into the next test
    changed = true;
    await Promise.allSettled([pending]);
  }

  return pending;
};

/**
 * Send a request as a user.
 * @param {string} token Session token.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {Record<string, any>} [body] Body.
 * @returns {Promise<Response>} Response.
 */
export const send = (token, method, path, body) =>
  requestJson(method, path, { body, token, origin: ORIGIN });

/**
 * Reset the database, and set up an admin, a GitHub App and a sign-up rule.
 * @returns {Promise<{ github: Awaited<ReturnType<typeof installFakeGitHub>>, adminToken: string,
 * adminPrehash: string, ruleId: string }>} Fake GitHub, which the caller restores, the admin’s
 * session token and password, and the rule.
 */
export const setUpRuleSite = async () => {
  await resetState();

  const github = await installFakeGitHub();
  const prehash = createPrehash();

  await requestJson('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: ORIGIN,
  });

  const adminToken = await signIn('admin', prehash);

  await configureGitHubApp(github);

  const response = await send(adminToken, 'PATCH', '/v1/settings', {
    sign_up_rules: [{ type: 'github_org', org: 'sveltia', role: 'editor' }],
  });

  const {
    sign_up_rules: [rule],
  } = await response.json();

  return { github, adminToken, adminPrehash: prehash, ruleId: rule.id };
};

/**
 * Create an editor as if the sign-up rule had let them in, checked just now.
 * @param {object} args Arguments.
 * @param {string} args.adminToken Admin’s session token.
 * @param {string} args.ruleId Rule.
 * @param {string} [args.login] Username, here and on GitHub.
 * @param {string} [args.externalId] ID on GitHub.
 * @param {boolean} [args.temporary] Whether to leave the temporary password in place.
 * @returns {Promise<{ id: string, token: string, username: string, prehash: string }>} Member, with
 * their session token and password.
 */
export const createRuleMember = async ({
  adminToken,
  ruleId,
  login = 'octocat',
  externalId = '501',
  temporary = false,
}) => {
  let prehash = createPrehash();

  const created = await send(adminToken, 'POST', '/v1/users', {
    username: login,
    name: login,
    role: 'editor',
    prehash,
    email: `${login}@example.com`,
  });

  const { user } = await created.json();
  let token = await signIn(login, prehash);

  if (!temporary) {
    const newPrehash = createPrehash();

    const changed = await send(token, 'POST', '/v1/auth/password', {
      current_prehash: prehash,
      new_prehash: newPrehash,
    });

    prehash = newPrehash;
    token = (await changed.json()).session_token;
  }

  await replaceProviderAccount(db, { userId: user.id, provider: 'github', externalId, login });
  await insertRuleMember(db, user.id, ruleId);

  return { id: user.id, token, username: login, prehash };
};

/**
 * Make the last check of a member’s membership an old one.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
export const expireMembershipCheck = async (userId) => {
  await db.run('UPDATE rule_member SET checked_at = ? WHERE user_id = ?', [
    Date.now() - 61 * 60 * 1000,
    userId,
  ]);
};

/**
 * Check whether a user is disabled.
 * @param {string} userId User ID.
 * @returns {Promise<boolean>} Result.
 */
export const isDisabled = async (userId) =>
  !!(await db.first('SELECT banned FROM "user" WHERE id = ?', [userId]))?.banned;

/**
 * Forget a member’s account on GitHub, as a re-key or a move to another instance does.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
export const unlinkMember = async (userId) => {
  await deleteProviderAccount(db, 'github', userId);
};
