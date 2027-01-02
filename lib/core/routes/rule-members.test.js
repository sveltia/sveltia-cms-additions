import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { github as githubProvider } from '../../git/github/index.js';
import { deleteGitHubUser, renameGitHubUser } from '../../test/fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createPrehash,
  db,
  requestJson,
  signIn,
} from '../../test/helpers.js';
import {
  createRuleMember,
  expireMembershipCheck,
  isDisabled,
  runWithChangeDuringCheck,
  send,
  setUpRuleSite,
  unlinkMember,
} from '../../test/rule-members.js';
import { cutOffUser } from '../auth/access.js';
import { clearDataKeyCache, rekeyDataKey } from '../crypto/data-key.js';
import { checkRuleMember } from '../rule-membership.js';
import { updateProviderLogin } from '../store/provider-accounts.js';
import { deleteRuleMember, findRuleMember } from '../store/users.js';

vi.mock('../auth/access.js', async (importOriginal) => {
  const original = /** @type {typeof import('../auth/access.js')} */ (await importOriginal());

  return { ...original, cutOffUser: vi.fn(original.cutOffUser) };
});

/** @type {Awaited<ReturnType<typeof setUpRuleSite>>} */
let site;

/**
 * Count the membership checks GitHub has been asked for.
 * @returns {number} Number of requests.
 */
const countChecks = () =>
  site.github.state.requests.filter((line) => line.startsWith('GET /orgs/sveltia/members/')).length;

/**
 * Count the audit log entries of an action about a user.
 * @param {string} action Action.
 * @param {string} userId User ID.
 * @returns {Promise<number>} Number of entries.
 */
const countLogged = async (action, userId) =>
  (
    await db.all('SELECT id FROM audit_log WHERE action = ? AND (actor_id = ? OR target = ?)', [
      action,
      userId,
      userId,
    ])
  ).length;

/**
 * Create a member who was last checked more than an hour ago.
 * @param {object} [options] Options for {@link createRuleMember}.
 * @returns {ReturnType<typeof createRuleMember>} Member.
 */
const createStaleMember = async (options = {}) => {
  const member = await createRuleMember({ ...site, ...options });

  await expireMembershipCheck(member.id);

  return member;
};

/**
 * Take a member out of the organization.
 * @returns {void}
 */
const leaveOrganization = () => {
  site.github.state.orgMembers.delete('octocat');
};

/**
 * Make GitHub take a while to answer membership checks, so that requests sent together overlap.
 * @returns {void}
 */
const slowDownChecks = () => {
  const fetch = vi.mocked(globalThis.fetch);
  const answer = /** @type {typeof globalThis.fetch} */ (fetch.getMockImplementation());

  fetch.mockImplementation(async (input, init) => {
    if (String(input instanceof Request ? input.url : input).includes('/members/')) {
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
    }

    return answer(input, init);
  });
};

/**
 * Send the same request several times at once.
 * @param {string} token Session token.
 * @returns {Promise<number[]>} Statuses.
 */
const sendTogether = async (token) =>
  (await Promise.all(Array.from({ length: 6 }, () => send(token, 'GET', '/v1/credentials')))).map(
    ({ status }) => status,
  );

const ROUTES = /** @type {const} */ ([
  ['GET', '/v1/credentials', undefined],
  ['GET', '/v1/comments?key=posts/hello', undefined],
  ['POST', '/v1/comments', { key: 'posts/hello', body: 'Hi' }],
  ['PATCH', '/v1/builds', { builds: [{ key: 'posts/hello@main', build_at: null }] }],
  ['GET', '/v1/locks', undefined],
  ['POST', '/v1/socket/ticket', undefined],
  ['GET', '/v1/schedules', undefined],
  ['PATCH', '/v1/auth/profile', { name: 'Renamed' }],
]);

beforeEach(async () => {
  site = await setUpRuleSite();
});

afterEach(() => {
  site.github.restore();
  // Failures queued on it and not used up would reach the next test; this keeps what it really does
  vi.mocked(cutOffUser).mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a sign-up rule member’s session', () => {
  test.each(ROUTES)(
    'is refused on %s %s once they’ve left the organization, and they’re disabled',
    async (method, path, body) => {
      const member = await createStaleMember();

      leaveOrganization();

      const response = await send(member.token, method, path, body);

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'user_disabled' } });
      await expect(isDisabled(member.id)).resolves.toBe(true);
      await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(1);
      expect((await send(member.token, method, path, body)).status).toBe(401);
    },
  );

  test.each(ROUTES)('works on %s %s while they’re still a member', async (method, path, body) => {
    const member = await createStaleMember();

    expect((await send(member.token, method, path, body)).ok).toBe(true);
    expect(countChecks()).toBe(1);
  });

  test('isn’t checked again within the hour', async () => {
    const member = await createRuleMember(site);

    leaveOrganization();

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect(countChecks()).toBe(0);
  });

  test('isn’t checked once an admin has adopted them', async () => {
    const member = await createStaleMember();

    await deleteRuleMember(db, member.id);
    leaveOrganization();

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect(countChecks()).toBe(0);
  });

  test('can’t replace a temporary password once they’ve left', async () => {
    const member = await createStaleMember({ temporary: true });

    leaveOrganization();

    const response = await send(member.token, 'POST', '/v1/auth/password', {
      current_prehash: member.prehash,
      new_prehash: createPrehash(),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'user_disabled' } });
    await expect(countLogged('auth.password_change', member.id)).resolves.toBe(0);
  });
});

describe('password sign-in by a sign-up rule member', () => {
  /**
   * Sign in with the member’s password.
   * @param {{ username: string, prehash: string }} member Member.
   * @returns {Promise<Response>} Response.
   */
  const signInAs = ({ username, prehash }) =>
    requestJson('POST', '/v1/auth/sign-in', { body: { username, prehash } });

  test('is refused once they’ve left, leaving no session and no sign-in on record', async () => {
    const member = await createStaleMember();
    const signIns = await countLogged('auth.sign_in', member.id);

    leaveOrganization();

    const response = await signInAs(member);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'user_disabled' } });
    await expect(isDisabled(member.id)).resolves.toBe(true);
    await expect(countLogged('auth.sign_in', member.id)).resolves.toBe(signIns);
    await expect(db.all('SELECT id FROM session WHERE userId = ?', [member.id])).resolves.toEqual(
      [],
    );
  });

  test('works while they’re still a member', async () => {
    const member = await createStaleMember();

    expect((await signInAs(member)).status).toBe(200);
    expect(countChecks()).toBe(1);
  });
});

describe('while GitHub can’t check the organization', () => {
  test('keeps the session working, asking at most once a minute', async () => {
    const member = await createStaleMember();

    site.github.state.membershipFails = true;
    leaveOrganization();

    const responses = [];

    for (let index = 0; index < 3; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      responses.push((await send(member.token, 'GET', '/v1/credentials')).status);
    }

    expect(responses).toEqual([200, 200, 200]);
    expect(countChecks()).toBe(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 1000);

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect(countChecks()).toBe(2);

    // Back again: once the minute is over, they’re found to have left
    site.github.state.membershipFails = false;

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    vi.setSystemTime(Date.now() + 61 * 1000);
    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(true);
  });

  test('forgets the backoff once they’re confirmed, and doesn’t count as confirming', async () => {
    const member = await createStaleMember();
    const checkedAt = (await findRuleMember(db, 'github', member.id))?.checked_at;

    site.github.state.membershipFails = true;
    await send(member.token, 'GET', '/v1/credentials');

    await expect(findRuleMember(db, 'github', member.id)).resolves.toMatchObject({
      checked_at: checkedAt,
      retry_at: expect.any(Number),
    });
    // Not 'member', even without asking, so a scheduled publish waits
    await expect(checkRuleMember(db, githubProvider, member.id, async () => null)).resolves.toBe(
      'unknown',
    );

    site.github.state.membershipFails = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 1000);
    await send(member.token, 'GET', '/v1/credentials');

    await expect(findRuleMember(db, 'github', member.id)).resolves.toMatchObject({
      retry_at: null,
    });
  });

  test('backs off when connecting to the provider throws', async () => {
    const member = await createStaleMember();

    vi.spyOn(console, 'error').mockImplementation(() => {});

    const connect = vi.spyOn(githubProvider, 'connect').mockRejectedValue(new Error('unavailable'));

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('requests a member sends at once', () => {
  test('share one check while GitHub can’t answer', async () => {
    const member = await createStaleMember();

    site.github.state.membershipFails = true;
    slowDownChecks();

    await expect(sendTogether(member.token)).resolves.toEqual(Array(6).fill(200));
    expect(countChecks()).toBe(1);
  });

  test('are all refused once they’ve left, with one check, cut-off and log entry', async () => {
    const member = await createStaleMember();

    leaveOrganization();
    slowDownChecks();
    // Replacing the temporary password cut them off once already
    vi.mocked(cutOffUser).mockClear();

    await expect(sendTogether(member.token)).resolves.toEqual(Array(6).fill(403));
    expect(countChecks()).toBe(1);
    expect(cutOffUser).toHaveBeenCalledTimes(1);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(1);
  });

  test('cut them off again if the first attempt fails, and are all refused', async () => {
    const member = await createStaleMember();

    leaveOrganization();
    slowDownChecks();
    vi.mocked(cutOffUser).mockClear();
    vi.mocked(cutOffUser).mockRejectedValueOnce(new Error('unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(sendTogether(member.token)).resolves.toEqual(Array(6).fill(403));
    expect(cutOffUser).toHaveBeenCalledTimes(2);
    await expect(isDisabled(member.id)).resolves.toBe(true);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(1);
    await expect(db.all('SELECT id FROM session WHERE userId = ?', [member.id])).resolves.toEqual(
      [],
    );
  });
});

describe('a cut-off that fails', () => {
  /**
   * Make a member who has left the organization, and make the next cut-offs fail.
   * @param {number} failures Number of cut-offs to fail.
   * @returns {ReturnType<typeof createRuleMember>} Member.
   */
  const createLeaver = async (failures) => {
    const member = await createStaleMember();

    // A Git token handed out before, which cutting them off revokes
    await db.run('UPDATE rule_member SET checked_at = ? WHERE user_id = ?', [
      Date.now(),
      member.id,
    ]);
    await send(member.token, 'GET', '/v1/auth/session');
    await expireMembershipCheck(member.id);
    leaveOrganization();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(cutOffUser).mockClear();

    for (let index = 0; index < failures; index += 1) {
      vi.mocked(cutOffUser).mockRejectedValueOnce(new Error('unavailable'));
    }

    return member;
  };

  /**
   * List the sessions and the Git tokens still to be revoked of a member.
   * @param {string} userId User ID.
   * @returns {Promise<any[]>} Rows.
   */
  const listAccess = async (userId) => [
    ...(await db.all('SELECT id FROM session WHERE userId = ?', [userId])),
    ...(await db.all(
      'SELECT id FROM issued_token WHERE user_id = ? AND revoke_requested_at IS NULL',
      [userId],
    )),
  ];

  test('is tried again at once, for a request on its own', async () => {
    const member = await createLeaver(1);

    await expect(listAccess(member.id)).resolves.toHaveLength(2);
    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(403);
    expect(cutOffUser).toHaveBeenCalledTimes(2);
    await expect(listAccess(member.id)).resolves.toEqual([]);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(1);
  });

  test('twice refuses every request, with the disabling on record', async () => {
    const member = await createLeaver(2);

    slowDownChecks();

    await expect(sendTogether(member.token)).resolves.toEqual(Array(6).fill(500));
    expect(cutOffUser).toHaveBeenCalledTimes(2);
    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(true);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(1);
  });
});

describe('a change an admin makes while GitHub is asked about a member', () => {
  /**
   * Send a member’s request, make a change while GitHub is being asked, then let GitHub answer.
   * @param {string} token Member’s session token.
   * @param {() => Promise<unknown>} change Change.
   * @returns {Promise<number>} Status of the request.
   */
  const changeDuringCheck = async (token, change) =>
    (await runWithChangeDuringCheck(() => send(token, 'GET', '/v1/credentials'), change)).status;

  /**
   * Make a change to a user as an admin.
   * @param {string} userId User ID.
   * @param {Record<string, any>} body Change.
   * @returns {Promise<void>}
   */
  const patchUser = async (userId, body) => {
    expect((await send(site.adminToken, 'PATCH', `/v1/users/${userId}`, body)).ok).toBe(true);
  };

  /**
   * Link the member to another account on GitHub, which is in the organization or not.
   * @param {string} userId User ID.
   * @returns {Promise<void>}
   */
  const linkAnother = async (userId) => {
    site.github.state.users.set('hubot', { id: 502, login: 'hubot', name: null });
    await patchUser(userId, { github: 'hubot' });
  };

  test.each([
    ['adopted', { adopted: true }],
    ['promoted', { role: 'admin' }],
  ])('lets someone %s meanwhile through, rather than disable them', async (_, body) => {
    const member = await createStaleMember();

    leaveOrganization();

    await expect(changeDuringCheck(member.token, () => patchUser(member.id, body))).resolves.toBe(
      200,
    );
    await expect(isDisabled(member.id)).resolves.toBe(false);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(0);
  });

  test('refuses someone unlinked meanwhile, without disabling them', async () => {
    const member = await createStaleMember();

    await expect(
      changeDuringCheck(member.token, () => patchUser(member.id, { github: null })),
    ).resolves.toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(false);
  });

  test.each([
    ['left', () => leaveOrganization()],
    ['is a member', () => {}],
    [
      'can’t be checked',
      () => {
        site.github.state.membershipFails = true;
      },
    ],
  ])('ignores the answer that the old account %s, once linked again', async (_, arrange) => {
    const member = await createStaleMember();
    const before = await findRuleMember(db, 'github', member.id);

    arrange();

    await changeDuringCheck(member.token, () => linkAnother(member.id));

    await expect(isDisabled(member.id)).resolves.toBe(false);
    // Neither confirmed nor put off, so the new account is asked about next
    await expect(findRuleMember(db, 'github', member.id)).resolves.toEqual({
      ...before,
      external_id: '502',
      login: 'hubot',
    });
  });

  test('ignores the answer about a rule that no longer is theirs', async () => {
    const member = await createStaleMember();

    leaveOrganization();

    await expect(
      changeDuringCheck(member.token, () =>
        db.run('UPDATE rule_member SET rule_id = ? WHERE user_id = ?', ['other', member.id]),
      ),
    ).resolves.toBe(200);
    await expect(isDisabled(member.id)).resolves.toBe(false);
  });

  test('records nothing more if an admin disabled them, and still cuts them off', async () => {
    const member = await createStaleMember();

    leaveOrganization();
    vi.mocked(cutOffUser).mockClear();

    await changeDuringCheck(member.token, () => patchUser(member.id, { disabled: true }));

    // The admin’s cut-off, and the rule’s
    expect(cutOffUser).toHaveBeenCalledTimes(2);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(0);
  });
});

describe('a member whose GitHub account isn’t linked any more', () => {
  /**
   * Sign in with the member’s password.
   * @param {{ username: string, prehash: string }} member Member.
   * @returns {Promise<Response>} Response.
   */
  const signInAs = ({ username, prehash }) =>
    requestJson('POST', '/v1/auth/sign-in', { body: { username, prehash } });

  /**
   * Check that a member is refused, without being disabled or GitHub being asked. Their session is
   * refused, unless it has ended already.
   * @param {{ id: string, token: string, username: string, prehash: string }} member Member.
   * @param {number} [status] Status expected of their session.
   * @returns {Promise<void>}
   */
  const expectRefused = async (member, status = 403) => {
    const signIns = await countLogged('auth.sign_in', member.id);

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(status);

    const response = await signInAs(member);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'user_disabled' } });
    await expect(db.all('SELECT id FROM session WHERE userId = ?', [member.id])).resolves.toEqual(
      [],
    );
    await expect(countLogged('auth.sign_in', member.id)).resolves.toBe(signIns);
    await expect(countLogged('user.rule_disable', member.id)).resolves.toBe(0);
    await expect(isDisabled(member.id)).resolves.toBe(false);
    expect(countChecks()).toBe(0);
  };

  test.each([
    ['just now', false],
    ['more than an hour ago', true],
  ])('is refused, having been checked %s, even while GitHub is down', async (_, stale) => {
    const member = stale ? await createStaleMember() : await createRuleMember(site);

    await db.run('UPDATE rule_member SET retry_at = ? WHERE user_id = ?', [
      Date.now() + 60 * 1000,
      member.id,
    ]);
    site.github.state.membershipFails = true;
    await unlinkMember(member.id);

    await expectRefused(member);
  });

  test.each([
    ['linking their account again', { github: 'octocat' }],
    ['adopting them', { adopted: true }],
    ['promoting them', { role: 'admin' }],
  ])('is let back in by an admin %s', async (_, change) => {
    const member = await createRuleMember(site);

    expect(
      (await send(site.adminToken, 'PATCH', `/v1/users/${member.id}`, { github: null })).ok,
    ).toBe(true);
    // The admin’s change has ended their session
    await expectRefused(member, 401);

    expect((await send(site.adminToken, 'PATCH', `/v1/users/${member.id}`, change)).ok).toBe(true);
    expect((await signInAs(member)).status).toBe(200);
  });

  test.each([
    ['linking their account again', { github: 'octocat' }],
    ['adopting them', { adopted: true }],
  ])('is refused after a re-key, and let back in by an admin %s', async (_, change) => {
    const member = await createRuleMember(site);

    await rekeyDataKey(db, 'previous-secret-0123456789abcdefghijklmn');
    clearDataKeyCache();

    const rekeyed = await requestJson('POST', '/v1/setup/secret', {
      body: { rekey: true },
      token: ADMIN_SECRET,
    });

    expect(rekeyed.status).toBe(200);
    expect((await signInAs(member)).status).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(false);

    await configureGitHubApp(site.github);

    const adminToken = await signIn('admin', site.adminPrehash);

    expect((await send(adminToken, 'PATCH', `/v1/users/${member.id}`, change)).ok).toBe(true);
    expect((await signInAs(member)).status).toBe(200);
  });

  test('is refused with an account linked only for another provider', async () => {
    const member = await createRuleMember(site);

    await db.run("UPDATE provider_account SET provider = 'gitea' WHERE user_id = ?", [member.id]);

    await expectRefused(member);
  });

  test('doesn’t affect a user no rule let in, who has no linked account', async () => {
    const member = await createRuleMember(site);

    await unlinkMember(member.id);
    await deleteRuleMember(db, member.id);

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
    expect((await signInAs(member)).status).toBe(200);
  });

  test('doesn’t lock out the last admin who can sign in', async () => {
    const member = await createRuleMember(site);

    await unlinkMember(member.id);
    await db.run('UPDATE "user" SET role = ? WHERE id = ?', ['admin', member.id]);
    await db.run('UPDATE "user" SET banned = 1 WHERE id != ?', [member.id]);

    expect((await send(member.token, 'GET', '/v1/credentials')).status).toBe(200);
  });
});

describe('a member who has renamed their GitHub account', () => {
  /**
   * Get the username stored for a member.
   * @param {string} userId User ID.
   * @returns {Promise<string | null | undefined>} Username.
   */
  const getLogin = async (userId) => (await findRuleMember(db, 'github', userId))?.login;

  /**
   * Send a member’s request.
   * @param {string} token Session token.
   * @returns {Promise<number>} Status.
   */
  const request = async (token) => (await send(token, 'GET', '/v1/credentials')).status;

  /**
   * Make someone else take a username, in the organization or not.
   * @param {string} login Username.
   * @param {boolean} isMember Whether they are a member.
   * @returns {void}
   */
  const takeName = (login, isMember) => {
    site.github.state.users.set(login, { id: 777, login, name: null });
    site.github.state.freedLogins.delete(login);

    if (isMember) {
      site.github.state.orgMembers.add(login);
    }
  };

  test.each([
    ['nobody has their old name', () => {}],
    ['someone outside it has their old name', () => takeName('octocat', false)],
  ])('keeps their account while in the organization, where %s', async (_, arrange) => {
    const member = await createStaleMember();

    renameGitHubUser(site.github.state, 'octocat', 'mona-lisa');
    arrange();

    expect(await request(member.token)).toBe(200);
    await expect(isDisabled(member.id)).resolves.toBe(false);
    await expect(getLogin(member.id)).resolves.toBe('mona-lisa');
    expect(
      site.github.state.requests.filter((line) => /^GET \/(user\/|orgs\/)/.test(line)),
    ).toEqual(['GET /user/501', 'GET /orgs/sveltia/members/mona-lisa']);
  });

  test.each([
    ['nobody has their old name', () => {}],
    ['a member has their old name', () => takeName('octocat', true)],
  ])('is disabled once they’ve left, where %s', async (_, arrange) => {
    const member = await createStaleMember();

    leaveOrganization();
    renameGitHubUser(site.github.state, 'octocat', 'mona-lisa');
    arrange();

    expect(await request(member.token)).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(true);
    await expect(getLogin(member.id)).resolves.toBe('mona-lisa');
  });

  test('is left alone while they can’t be looked up, and asked about again later', async () => {
    const member = await createStaleMember();

    renameGitHubUser(site.github.state, 'octocat', 'mona-lisa');
    site.github.state.userByIdFails = true;

    expect(await request(member.token)).toBe(200);
    expect(await request(member.token)).toBe(200);
    await expect(isDisabled(member.id)).resolves.toBe(false);
    await expect(getLogin(member.id)).resolves.toBe('octocat');
    expect(countChecks()).toBe(0);
    expect(site.github.state.requests.filter((line) => line === 'GET /user/501')).toHaveLength(1);
  });

  test.each([
    ['nobody has their name', () => {}],
    ['a member has taken their name', () => takeName('octocat', true)],
  ])('is disabled once their account is deleted, where %s', async (_, arrange) => {
    const member = await createStaleMember();

    deleteGitHubUser(site.github.state, 'octocat');
    arrange();

    expect(await request(member.token)).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(true);
  });

  test.each([
    ['a member', () => {}, 200],
    ['no longer one', () => leaveOrganization(), 403],
  ])('is asked about by name if the app can’t see them by ID, as %s', async (_, arrange, code) => {
    const member = await createStaleMember();

    site.github.state.hiddenUserIds.add(501);
    arrange();

    expect(await request(member.token)).toBe(code);
  });

  test('is found if they are renamed between the two requests', async () => {
    const member = await createStaleMember();

    await runWithChangeDuringCheck(
      () => request(member.token),
      () => renameGitHubUser(site.github.state, 'octocat', 'mona-lisa'),
    ).then((status) => expect(status).toBe(200));
    await expect(isDisabled(member.id)).resolves.toBe(false);
    await expect(getLogin(member.id)).resolves.toBe('mona-lisa');
  });

  test('isn’t taken for another account once the new name is saved meanwhile', async () => {
    const member = await createStaleMember();

    leaveOrganization();

    const status = await runWithChangeDuringCheck(
      () => request(member.token),
      () => updateProviderLogin(db, 'github', member.id, 'mona-lisa'),
    );

    expect(status).toBe(403);
    await expect(isDisabled(member.id)).resolves.toBe(true);
  });

  test('doesn’t have the new name saved on an account linked meanwhile', async () => {
    const member = await createStaleMember();

    renameGitHubUser(site.github.state, 'octocat', 'mona-lisa');

    await runWithChangeDuringCheck(
      () => request(member.token),
      async () => {
        const body = { github: 'hubot' };

        expect((await send(site.adminToken, 'PATCH', `/v1/users/${member.id}`, body)).ok).toBe(
          true,
        );
      },
    );

    await expect(getLogin(member.id)).resolves.toBe('hubot');
  });
});
