import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { listEndedClients, orphanLocks } from '../../core/locks.js';
import { checkRuleMembers } from '../../core/rule-membership.js';
import { listStaleRuleMembers } from '../../core/store/users.js';
import {
  ADMIN_SECRET,
  createAdmin,
  db,
  getDefaultTenantObject,
  request,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import {
  createRuleMember,
  expireMembershipCheck,
  isDisabled,
  send,
  setUpRuleSite,
  unlinkMember,
} from '../../test/rule-members.js';

import { createLockSockets, SWEEP_INTERVAL } from './lock-sockets.js';

vi.mock('../../core/locks.js', async (importOriginal) => {
  const original = /** @type {typeof import('../../core/locks.js')} */ (await importOriginal());

  return {
    ...original,
    listEndedClients: vi.fn(original.listEndedClients),
    orphanLocks: vi.fn(original.orphanLocks),
  };
});

vi.mock('../../core/rule-membership.js', async (importOriginal) => {
  const original = /** @type {typeof import('../../core/rule-membership.js')} */ (
    await importOriginal()
  );

  return {
    ...original,
    checkRuleMembers: vi.fn(original.checkRuleMembers),
  };
});

const ORIGIN = 'https://cms.example';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the sweep before a broadcast', () => {
  /**
   * Create a stand-in for a connection, which records what it receives.
   * @param {string} sessionId Session ID.
   * @param {string} [userId] User ID.
   * @returns {any} Connection.
   */
  const createSocket = (sessionId, userId = 'u') => {
    let attachment = { connection: `c-${sessionId}`, userId, sessionId };

    return {
      received: /** @type {any[]} */ ([]),
      send(/** @type {string} */ data) {
        this.received.push(JSON.parse(data));
      },
      close: vi.fn(),
      serializeAttachment: (/** @type {any} */ value) => {
        attachment = value;
      },
      deserializeAttachment: () => attachment,
    };
  };

  /**
   * Create lock connections over stand-ins.
   * @param {any[]} connections Connections.
   * @returns {ReturnType<typeof createLockSockets>} Lock connections.
   */
  const createSockets = (connections) =>
    createLockSockets({
      ctx: /** @type {any} */ ({ getWebSockets: () => connections }),
      getDb: () => /** @type {any} */ ({}),
      wakeAt: async () => {},
      prepareStorage: async () => true,
      getGitProvider: async () => /** @type {any} */ ({}),
      getKeys: async () => null,
      runInBackground: (task) => {
        task();
      },
    });

  beforeEach(() => {
    vi.mocked(listEndedClients).mockReset();
    vi.mocked(listEndedClients).mockResolvedValue([]);
    // No database here, and no one to check unless a test says so
    vi.mocked(checkRuleMembers).mockReset();
    vi.mocked(checkRuleMembers).mockResolvedValue();
    vi.mocked(orphanLocks).mockReset();
    vi.mocked(orphanLocks).mockResolvedValue(false);
  });

  test('doesn’t wait for a slow membership check, and runs one at a time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    /**
     * Report a user to keep out, as the check in progress would.
     * @type {(userId: string) => Promise<void>}
     */
    let refuse = async () => {};

    vi.mocked(checkRuleMembers).mockImplementation((_, { onRefused }) => {
      refuse = onRefused;

      return new Promise(() => {});
    });

    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    await broadcast({ n: 1 });
    vi.setSystemTime(Date.now() + SWEEP_INTERVAL);
    await broadcast({ n: 2 });

    expect(connections[0].received).toEqual([{ n: 1 }, { n: 2 }]);
    expect(checkRuleMembers).toHaveBeenCalledTimes(1);
    expect(connections[0].close).not.toHaveBeenCalled();

    refuse('u');
    await vi.waitFor(() => expect(connections[0].close).toHaveBeenCalled());
  });

  test('sends and keeps the connections if the membership check fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    vi.mocked(checkRuleMembers).mockRejectedValue(new Error('unavailable'));
    await broadcast({ n: 1 });

    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(connections[0].received).toEqual([{ n: 1 }]);
    expect(connections[0].close).not.toHaveBeenCalled();
  });

  test('runs at most once a minute, with one check for every connection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const connections = [createSocket('a'), createSocket('b')];
    const { broadcast } = createSockets(connections);

    await broadcast({ n: 1 });
    await broadcast({ n: 2 });
    vi.setSystemTime(Date.now() + SWEEP_INTERVAL - 1);
    await broadcast({ n: 3 });

    expect(listEndedClients).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listEndedClients).mock.calls[0][1]).toHaveLength(2);

    vi.setSystemTime(Date.now() + 1);
    await broadcast({ n: 4 });

    expect(listEndedClients).toHaveBeenCalledTimes(2);
    expect(connections[0].received.map(({ n }) => n)).toEqual([1, 2, 3, 4]);
  });

  test('keeps the order of messages broadcast while it runs', async () => {
    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    await Promise.all([broadcast({ n: 1 }), broadcast({ n: 2 })]);

    expect(connections[0].received.map(({ n }) => n)).toEqual([1, 2]);
  });

  test('sends all the same if the check fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const connections = [createSocket('a')];
    const { broadcast } = createSockets(connections);

    vi.mocked(listEndedClients).mockRejectedValue(new Error('unavailable'));
    await broadcast({ n: 1 });

    expect(connections[0].received).toEqual([{ n: 1 }]);
    expect(connections[0].close).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });
});

describe('a lock connection whose session has ended', () => {
  /** @type {WebSocket[]} */
  const opened = [];
  /** @type {string} */
  let token;
  /** @type {string} */
  let adminPrehash;
  let cases = 0;

  /**
   * Open a lock connection, and record what it receives.
   * @returns {Promise<{ messages: any[], closed: Promise<number> }>} Connection.
   */
  const connect = async () => {
    const { ticket } = await (
      await requestJson('POST', '/v1/socket/ticket', { token, origin: ORIGIN })
    ).json();

    const response = await request(`/v1/socket?ticket=${ticket}`, {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    const ws = /** @type {WebSocket} */ (response.webSocket);
    /** @type {any[]} */
    const messages = [];
    /** @type {Promise<number>} */
    const closed = new Promise((resolve) => {
      ws.addEventListener('close', ({ code }) => resolve(code));
    });

    ws.accept();
    ws.addEventListener('message', ({ data }) => {
      messages.push(JSON.parse(/** @type {string} */ (data)));
    });
    opened.push(ws);
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    return { messages, closed };
  };

  beforeEach(async () => {
    // Back to the real one
    vi.mocked(listEndedClients).mockReset();
    await resetState();

    const { prehash } = await createAdmin();

    await requestJson('POST', '/v1/setup/admin', {
      body: { username: 'admin', prehash, allow_origin: true },
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });
    adminPrehash = prehash;
    token = await signIn('admin', prehash);
  });

  afterEach(() => {
    opened.splice(0).forEach((ws) => ws.close());
  });

  test.each([
    ['deleted', 'DELETE FROM session WHERE id = ?'],
    ['expired', "UPDATE session SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE id = ?"],
  ])(
    'is closed at the next broadcast, and gets nothing, once the session is %s',
    async (_, sql) => {
      const idle = await connect();
      const ended = await runInDurableObject(getDefaultTenantObject(), (_instance, state) =>
        state.storage.sql.exec('SELECT id FROM session').toArray(),
      );

      // Another session of the same user, which stays
      token = await signIn('admin', adminPrehash);

      const live = await connect();

      // Past the last sweep of the instance, which the previous case may have made
      vi.useFakeTimers({ toFake: ['Date'] });
      cases += 2;
      vi.setSystemTime(Date.now() + SWEEP_INTERVAL * cases);

      await runInDurableObject(getDefaultTenantObject(), async (instance, state) => {
        ended.forEach(({ id }) => state.storage.sql.exec(sql, id));
        await /** @type {any} */ (instance).broadcast({ type: 'credentials' });
      });

      await expect(idle.closed).resolves.toBe(1008);
      expect(idle.messages.map(({ type }) => type)).toEqual(['snapshot']);
      await vi.waitFor(() =>
        expect(live.messages.map(({ type }) => type)).toEqual(['snapshot', 'credentials']),
      );
    },
  );
});

describe('the lock connection of a sign-up rule member', () => {
  /** @type {WebSocket[]} */
  const opened = [];
  /** @type {Awaited<ReturnType<typeof setUpRuleSite>>} */
  let site;
  // Each sweep goes a little further ahead, past the last one of the instance, but within the hour
  // for which a membership check counts
  let cases = 10;

  /**
   * Open a member’s lock connection.
   * @param {string} token Session token.
   * @returns {Promise<{ messages: any[], closed: () => number | undefined }>} Connection.
   */
  const connect = async (token) => {
    const { ticket } = await (await send(token, 'POST', '/v1/socket/ticket')).json();

    const response = await request(`/v1/socket?ticket=${ticket}`, {
      headers: { Upgrade: 'websocket', Origin: ORIGIN },
    });

    const ws = /** @type {WebSocket} */ (response.webSocket);
    /** @type {any[]} */
    const messages = [];
    /** @type {number | undefined} */
    let code;

    ws.addEventListener('close', (event) => {
      ({ code } = event);
    });
    ws.accept();
    ws.addEventListener('message', ({ data }) => {
      messages.push(JSON.parse(/** @type {string} */ (data)));
    });
    opened.push(ws);
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    return { messages, closed: () => code };
  };

  /**
   * Broadcast past the last sweep, and wait for what it started.
   * @returns {Promise<void>}
   */
  const sweep = async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    cases += 2;
    vi.setSystemTime(Date.now() + SWEEP_INTERVAL * cases);

    await runInDurableObject(getDefaultTenantObject(), async (instance) => {
      await instance.broadcast({ type: 'test' });
      await instance.waitForBackgroundTasks();
    });
  };

  beforeEach(async () => {
    vi.mocked(listEndedClients).mockReset();
    vi.mocked(checkRuleMembers).mockReset();
    vi.mocked(orphanLocks).mockReset();
    site = await setUpRuleSite();
  });

  afterEach(() => {
    opened.splice(0).forEach((ws) => ws.close());
    site.github.restore();
  });

  test('is closed once they’ve left the organization, while a member’s stays', async () => {
    const leaver = await createRuleMember(site);

    site.github.state.users.set('hubot', { id: 502, login: 'hubot', name: null });
    site.github.state.orgMembers.add('hubot');

    const stayer = await createRuleMember({ ...site, login: 'hubot', externalId: '502' });
    const left = await connect(leaver.token);
    const stayed = await connect(stayer.token);

    await expireMembershipCheck(leaver.id);
    await expireMembershipCheck(stayer.id);
    site.github.state.orgMembers.delete('octocat');
    await sweep();

    await vi.waitFor(() => expect(left.closed()).toBe(1008));
    expect(stayed.closed()).toBeUndefined();
    // Disabled when they ask for a new ticket, not here
    await expect(isDisabled(leaver.id)).resolves.toBe(false);
    expect((await send(leaver.token, 'POST', '/v1/socket/ticket')).status).toBe(403);
    await expect(isDisabled(leaver.id)).resolves.toBe(true);
  });

  test('stays, and gets the message, while GitHub can’t check the organization', async () => {
    const member = await createRuleMember(site);
    const connection = await connect(member.token);

    await expireMembershipCheck(member.id);
    site.github.state.membershipFails = true;
    await sweep();

    await vi.waitFor(() => expect(connection.messages).toContainEqual({ type: 'test' }));
    expect(site.github.state.requests).toContain('GET /orgs/sveltia/members/octocat');
    expect(connection.closed()).toBeUndefined();
  });

  test('is closed once their account on GitHub is unlinked, however recently checked', async () => {
    const member = await createRuleMember(site);
    const connection = await connect(member.token);

    await unlinkMember(member.id);
    await sweep();

    await vi.waitFor(() => expect(connection.closed()).toBe(1008));
    await expect(isDisabled(member.id)).resolves.toBe(false);
  });

  test('is due a check if they were never confirmed', async () => {
    const member = await createRuleMember(site);

    await db.run('UPDATE rule_member SET checked_at = NULL WHERE user_id = ?', [member.id]);

    await runInDurableObject(getDefaultTenantObject(), async (instance) => {
      await expect(listStaleRuleMembers(instance.db, 'github', [member.id], 0)).resolves.toEqual([
        member.id,
      ]);
    });
  });

  test('is found among more connected users than one query takes values', async () => {
    const member = await createRuleMember(site);

    await expireMembershipCheck(member.id);

    const others = Array.from({ length: 250 }, (_, index) => `other-${index}`);

    await runInDurableObject(getDefaultTenantObject(), async (instance) => {
      // The member last, past the first chunk
      const checkedBy = Date.now() - 60 * 60 * 1000;
      /**
       * List which users are due a check.
       * @param {string[]} userIds User IDs.
       * @returns {Promise<string[]>} Those due.
       */
      const listDue = (userIds) => listStaleRuleMembers(instance.db, 'github', userIds, checkedBy);

      await expect(listDue([...others, member.id])).resolves.toEqual([member.id]);
      await expect(listDue(others)).resolves.toEqual([]);
      await expect(listDue([])).resolves.toEqual([]);
    });
  });
});
