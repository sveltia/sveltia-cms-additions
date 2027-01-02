import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { getDataKeys } from '../../core/crypto/data-key.js';
import { replaceProviderAccount } from '../../core/store/provider-accounts.js';
import { findRuleMember, insertRuleMember } from '../../core/store/users.js';
import { forgejo, gitea } from '../../git/gitea/index.js';
import { github } from '../../git/github/index.js';
import { gitlab } from '../../git/gitlab/index.js';
import {
  deleteGiteaUser,
  FAKE_GITEA_URL,
  installFakeGitea,
  renameGiteaUser,
} from '../../test/fake-gitea.js';
import { FAKE_GITLAB_URL, installFakeGitLab } from '../../test/fake-gitlab.js';
import { ADMIN_SECRET, createAdmin, createSite, createUser } from '../../test/memory-site.js';

/**
 * Sign-up rule members who rename their account on GitLab, Gitea or Forgejo, whom the hourly check
 * asks about by their ID. GitHub’s are in `lib/core/routes/rule-members.test.js`.
 */

/**
 * A provider, as the tests drive its fake. The member is `ada`, ID 21, in the organization or group
 * `acme`.
 * @typedef {object} Host
 * @property {string} id Provider ID.
 * @property {any} provider Adapter.
 * @property {string} ruleType Type of its sign-up rules.
 * @property {(send: any, extra?: object) => Promise<{ fake: any, state: any }>} connect Install the fake and connect
 * the site to it.
 * @property {(state: any, from: string, to: string) => void} rename Rename the member.
 * @property {(state: any, name: string) => void} leave Take the member out.
 * @property {(state: any, name: string) => void} remove Delete the member’s account.
 * @property {(state: any, name: string, isMember: boolean) => void} take Give someone else a name.
 * @property {(state: any) => void} fail Make asking about the member fail.
 * @property {(state: any) => void} hideGroup Hide the group from the service.
 * @property {(state: any) => void} removeGroup Remove the group.
 * @property {string[]} lookups Requests a check of a member renamed to `adele` makes.
 */

/**
 * Connect a site to the fake Gitea.
 * @param {any} send Function that sends a request.
 * @param {string} id Provider ID.
 * @param {string} [url] URL of the instance.
 * @returns {Promise<Response>} Response.
 */
const connect = (send, id, url = FAKE_GITEA_URL) =>
  send('POST', `/v1/setup/${id}`, {
    body: {
      url,
      repo: 'acme/site',
      editor: { login: 'cms-editor', password: 'editor-pass' },
      viewer: { login: 'cms-viewer', password: 'viewer-pass' },
    },
    token: ADMIN_SECRET,
  });

/**
 * Get the keys a site keeps its secrets with.
 * @param {any} db Database.
 * @returns {Promise<any>} Keys.
 */
const readKeys = async (db) => getDataKeys(db, ADMIN_SECRET);

/**
 * Create the description of Gitea or Forgejo.
 * @param {any} provider Adapter.
 * @returns {Host} Description.
 */
const describeGitea = (provider) => ({
  id: provider.id,
  provider,
  ruleType: `${provider.id}_org`,
  connect: async (send) => {
    const fake = installFakeGitea({ forgejo: provider.id === 'forgejo' });

    fake.state.orgMembers.add('cms-editor');
    await connect(send, provider.id);

    return { fake, state: fake.state };
  },
  rename: renameGiteaUser,
  leave: (state, name) => {
    state.orgMembers.delete(name);
    state.publicMembers.delete(name);
  },
  remove: deleteGiteaUser,
  take: (state, name, isMember) => {
    state.users.set(name, { id: 99, login: name, password: 'x' });

    if (isMember) {
      state.orgMembers.add(name);
    }
  },
  fail: (state) => {
    Object.assign(state, { membersFail: true });
  },
  hideGroup: (state) => {
    // The bot is taken out of a private organization
    Object.assign(state, { orgPrivate: true });
    state.orgMembers.delete('cms-editor');
  },
  removeGroup: (state) => {
    Object.assign(state, { orgMissing: true });
  },
  lookups: [
    'GET /api/v1/orgs/acme/members/ada',
    'GET /api/v1/orgs/acme/members/adele',
    'GET /api/v1/users/adele',
  ],
});

/** @type {Host} */
const gitlabHost = {
  id: 'gitlab',
  provider: gitlab,
  ruleType: 'gitlab_group',
  connect: async (send, extra = {}) => {
    const fake = installFakeGitLab();

    await send('POST', '/v1/setup/gitlab', {
      body: {
        url: FAKE_GITLAB_URL,
        project: 'acme/web/site',
        editor_token: fake.addToken(11),
        viewer_token: fake.addViewerProjectToken(),
        ...extra,
      },
      token: ADMIN_SECRET,
    });

    return { fake, state: fake.state };
  },
  rename: (state, _, to) => {
    Object.assign(state.users.get(21), { username: to });
  },
  leave: (state) => {
    state.groups.get('acme').delete(21);
  },
  remove: (state) => {
    state.users.delete(21);
    state.groups.get('acme').delete(21);
  },
  take: (state, name, isMember) => {
    state.users.set(99, { id: 99, username: name, name });

    if (isMember) {
      state.groups.get('acme').add(99);
    }
  },
  fail: (state) => {
    state.failingGroups.add('acme');
  },
  hideGroup: (state) => {
    state.hiddenGroups.add('acme');
  },
  removeGroup: (state) => {
    state.groups.delete('acme');
  },
  lookups: ['GET /api/v4/groups/acme/members/all/21'],
};

describe.each([describeGitea(gitea), describeGitea(forgejo), gitlabHost])(
  'a renamed member on $id',
  (host) => {
    /** @type {ReturnType<typeof createSite>} */
    let site;
    /** @type {any} */
    let fake;
    /** @type {any} */
    let state;
    /** @type {{ id: string, token: string }} */
    let member;

    beforeEach(async () => {
      site = createSite({ gitProviders: [github, host.provider] });

      const adminToken = await createAdmin(site.send);

      ({ fake, state } = await host.connect(site.send));

      const saved = await site.send('PATCH', '/v1/settings', {
        body: { sign_up_rules: [{ type: host.ruleType, org: 'acme', role: 'editor' }] },
        token: adminToken,
      });
      const {
        sign_up_rules: [rule],
      } = await saved.json();

      member = await createUser(site.send, adminToken, 'ada', 'editor');
      await replaceProviderAccount(site.db, {
        userId: member.id,
        provider: host.id,
        externalId: '21',
        login: 'ada',
      });
      await insertRuleMember(site.db, member.id, rule.id);
      await site.db.run('UPDATE rule_member SET checked_at = 0');
      state.requests.length = 0;
    });

    afterEach(() => {
      fake.restore();
      vi.restoreAllMocks();
    });

    /**
     * Send the member’s request.
     * @returns {Promise<number>} Status.
     */
    const request = async () =>
      (await site.send('GET', '/v1/credentials', { token: member.token })).status;

    /**
     * Get the username stored for the member.
     * @returns {Promise<string | null | undefined>} Username.
     */
    const getLogin = async () => (await findRuleMember(site.db, host.id, member.id))?.login;

    /**
     * Check whether the member has been disabled.
     * @returns {Promise<boolean>} Result.
     */
    const isDisabled = async () =>
      !!(await site.db.all('SELECT banned FROM "user" WHERE id = ?', [member.id]))[0].banned;

    test.each([
      ['nobody has their old name', undefined],
      ['someone outside has their old name', false],
    ])('keeps their account while a member, where %s', async (_, taken) => {
      host.rename(state, 'ada', 'adele');

      if (taken !== undefined) {
        host.take(state, 'ada', taken);
      }

      await expect(request()).resolves.toBe(200);
      await expect(isDisabled()).resolves.toBe(false);
      await expect(getLogin()).resolves.toBe('adele');
    });

    test.each([
      ['is gone', 'removeGroup'],
      ['is hidden from the service', 'hideGroup'],
    ])('is left alone, as is everyone, while the group %s', async (_, change) => {
      host[/** @type {'removeGroup' | 'hideGroup'} */ (change)](state);

      await expect(request()).resolves.toBe(200);
      await expect(isDisabled()).resolves.toBe(false);
    });

    test('is disabled once they’ve left a group that is there', async () => {
      host.leave(state, 'ada');

      await expect(request()).resolves.toBe(403);
      await expect(isDisabled()).resolves.toBe(true);
    });

    test('is looked up with few requests', async () => {
      host.rename(state, 'ada', 'adele');

      await expect(request()).resolves.toBe(200);
      expect(state.requests).toEqual(host.lookups);
    });

    test.each([
      ['nobody has their old name', undefined],
      ['a member has their old name', true],
    ])('is disabled once they’ve left, where %s', async (_, taken) => {
      host.rename(state, 'ada', 'adele');
      host.leave(state, 'adele');

      if (taken !== undefined) {
        host.take(state, 'ada', taken);
      }

      await expect(request()).resolves.toBe(403);
      await expect(isDisabled()).resolves.toBe(true);
    });

    test('is left alone while they can’t be looked up, and asked about again later', async () => {
      host.rename(state, 'ada', 'adele');
      host.fail(state);

      await expect(request()).resolves.toBe(200);

      const count = state.requests.length;

      await expect(request()).resolves.toBe(200);
      expect(state.requests).toHaveLength(count);
      await expect(isDisabled()).resolves.toBe(false);
      await expect(getLogin()).resolves.toBe('ada');
    });

    test.each([
      ['nobody has their name', undefined],
      ['a member has taken their name', true],
    ])('is disabled once their account is deleted, where %s', async (_, taken) => {
      host.remove(state, 'ada');

      if (taken !== undefined) {
        host.take(state, 'ada', taken);
      }

      await expect(request()).resolves.toBe(403);
      await expect(isDisabled()).resolves.toBe(true);
    });
  },
);

describe.each([describeGitea(gitea), describeGitea(forgejo)])(
  'looking a member up on $id',
  (host) => {
    /** @type {any} */
    let fake;
    /** @type {any} */
    let connection;

    beforeEach(async () => {
      const site = createSite({ gitProviders: [github, host.provider] });

      await createAdmin(site.send);
      ({ fake } = await host.connect(site.send));

      const { keys } = await readKeys(site.db);

      connection = await host.provider.connect(site.db, keys);
    });

    afterEach(() => {
      fake.restore();
    });

    const ADA = { id: '21', login: 'ada' };

    /**
     * Ask whether ada belongs to the organization.
     * @returns {Promise<boolean | null>} Result.
     */
    const ask = () => connection.isGroupMember('acme', ADA);

    /**
     * Change what the instance does once a request has been answered.
     * @param {string} part Part of the request’s URL.
     * @param {(response: Response) => Response | void} change Change, which may replace the answer.
     * @returns {void}
     */
    const after = (part, change) => {
      const fetch = vi.mocked(globalThis.fetch);
      const answer = /** @type {typeof globalThis.fetch} */ (fetch.getMockImplementation());

      fetch.mockImplementation(async (input, init) => {
        const response = await answer(input, init);
        const address = String(input instanceof Request ? input.url : input);

        return (address.includes(part) && change(response)) || response;
      });
    };

    /**
     * Rename ada, and let someone else take the old name, so only the list can tell who they are.
     * @returns {void}
     */
    const hideBehindOldName = () => {
      renameGiteaUser(fake.state, 'ada', 'adele');
      fake.state.users.set('ada', { id: 99, login: 'ada', password: 'x' });
    };

    /**
     * Count the requests for the member list.
     * @returns {number} Number.
     */
    const countPages = () =>
      fake.state.requests.filter((line) => line === 'GET /api/v1/orgs/acme/members').length;

    test('finds a member who keeps their username with two requests', async () => {
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(true);
      expect(fake.state.requests).toEqual([
        'GET /api/v1/orgs/acme/members/ada',
        'GET /api/v1/users/ada',
      ]);
    });

    test('follows two renames', async () => {
      renameGiteaUser(fake.state, 'ada', 'adele');
      renameGiteaUser(fake.state, 'adele', 'adelaide');
      // The instance sends each old name to the next one only here
      fake.state.renames.set('ada', 'adele');
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(true);
      expect(countPages()).toBe(0);
    });

    test('searches the members after more renames than it follows', async () => {
      fake.state.orgMembers = new Set(['cms-editor', 'ada']);
      renameGiteaUser(fake.state, 'ada', 'adelaide');
      fake.state.renames = new Map([
        ['ada', 'one'],
        ['one', 'two'],
        ['two', 'three'],
      ]);
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(true);
      expect(countPages()).toBe(1);
    });

    test.each([
      ['nowhere', null],
      ['another origin', 'https://elsewhere.example/api/v1/orgs/acme/members/hubot'],
      ['another path', '/api/v1/orgs/apex/members/adele'],
      ['a further path', '/api/v1/orgs/acme/members/adele/tokens'],
      ['a name that can’t be one', '/api/v1/orgs/acme/members/a%2Fb'],
      ['a broken encoding', '/api/v1/orgs/acme/members/%E0%A4%A'],
      ['a broken address', 'https://['],
    ])('searches the members if an old name is sent to %s', async (_, location) => {
      renameGiteaUser(fake.state, 'ada', 'adele');
      after(
        '/members/ada',
        () =>
          new Response(null, {
            status: 307,
            headers: location === null ? {} : { Location: location },
          }),
      );
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(true);
      expect(fake.state.requests).toEqual([
        'GET /api/v1/orgs/acme/members/ada',
        'GET /api/v1/orgs/acme/members',
      ]);
    });

    test('isn’t taken in by a new name that is someone else’s by the next request', async () => {
      renameGiteaUser(fake.state, 'ada', 'adele');
      after('/members/adele', () => {
        renameGiteaUser(fake.state, 'adele', 'adelaide');
        fake.state.users.set('adele', { id: 99, login: 'adele', password: 'x' });
      });

      await expect(ask()).resolves.toBe(true);
    });

    test('searches the members if renamed between asking and checking the name', async () => {
      after('/members/ada', () => renameGiteaUser(fake.state, 'ada', 'adele'));

      await expect(ask()).resolves.toBe(true);
    });

    test('reads the list once if one request gives it all', async () => {
      hideBehindOldName();
      fake.state.orgMembers.delete('adele');
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(false);
      expect(countPages()).toBe(1);
    });

    test('reads a list of several pages twice before saying someone isn’t in it', async () => {
      hideBehindOldName();
      fake.state.maxPageSize = 1;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer']);
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(false);
      expect(countPages()).toBe(4);
    });

    test('can’t tell if the total changes between pages', async () => {
      hideBehindOldName();
      fake.state.maxPageSize = 1;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer', 'adele']);
      after('/members?page=2', () => {});
      after('/members?page=1', () => {
        fake.state.orgMembers.delete('cms-viewer');
      });
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBeNull();
      expect(countPages()).toBe(2);
    });

    test('can’t tell if a removal and an addition leave the total as it was', async () => {
      hideBehindOldName();
      fake.state.maxPageSize = 2;
      fake.state.users.set('zed', { id: 98, login: 'zed', password: 'x' });
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer', 'adele']);

      let changed = false;

      after('/members?page=1', () => {
        if (!changed) {
          changed = true;
          fake.state.orgMembers.delete('cms-viewer');
          fake.state.orgMembers.add('zed');
        }
      });

      // The second reading finds them
      await expect(ask()).resolves.toBe(true);

      changed = false;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer', 'zed']);
      fake.state.users.set('yan', { id: 97, login: 'yan', password: 'x' });
      after('/members?page=1', () => {
        fake.state.orgMembers = new Set(['cms-editor', 'zed', 'yan']);
      });

      await expect(ask()).resolves.toBeNull();
    });

    test('can’t tell if the pages list someone twice', async () => {
      hideBehindOldName();
      fake.state.maxPageSize = 1;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer']);
      after('/members?page=2', () =>
        Response.json([{ id: 11, login: 'cms-editor' }], { headers: { 'X-Total-Count': '2' } }),
      );

      await expect(ask()).resolves.toBeNull();
    });

    test('reads to an empty page, twice, without a total', async () => {
      hideBehindOldName();
      fake.state.noTotalCount = true;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer']);
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(false);
      expect(countPages()).toBe(4);
    });

    test('goes by the old name if the list is too long to read twice', async () => {
      hideBehindOldName();
      fake.state.maxPageSize = 1;
      fake.state.orgMembers = new Set();

      for (let index = 0; index < 11; index += 1) {
        const login = `user-${index}`;

        fake.state.users.set(login, { id: 100 + index, login, password: 'x' });
        fake.state.orgMembers.add(login);
      }

      fake.state.publicMembers = fake.state.orgMembers;
      fake.state.orgMembers.add('cms-editor');

      await expect(ask()).resolves.toBe(false);
    });

    test('follows an instance served under a path', async () => {
      const site = createSite({ gitProviders: [github, host.provider] });

      fake.restore();
      await createAdmin(site.send);

      const installed = installFakeGitea({ forgejo: host.id === 'forgejo' });

      fake = installed;
      fake.state.basePath = '/git';
      fake.state.orgMembers.add('cms-editor');
      await connect(site.send, host.id, `${FAKE_GITEA_URL}/git`);

      const { keys } = await readKeys(site.db);
      const moved = /** @type {any} */ (await host.provider.connect(site.db, keys));

      renameGiteaUser(fake.state, 'ada', 'adele');
      fake.state.requests.length = 0;

      await expect(moved.isGroupMember('acme', ADA)).resolves.toBe(true);
      expect(fake.state.requests).toEqual([
        'GET /git/api/v1/orgs/acme/members/ada',
        'GET /git/api/v1/orgs/acme/members/adele',
        'GET /git/api/v1/users/adele',
      ]);
    });

    test('finds a private user, renamed or not', async () => {
      fake.state.privateUsers.add('ada');
      await expect(ask()).resolves.toBe(true);

      renameGiteaUser(fake.state, 'ada', 'adele');
      await expect(ask()).resolves.toBe(true);
    });

    test('reads every page of members, even if the instance gives fewer than asked for', async () => {
      fake.state.maxPageSize = 1;
      fake.state.orgMembers = new Set(['cms-editor', 'cms-viewer', 'ada']);
      hideBehindOldName();
      fake.state.requests.length = 0;

      await expect(ask()).resolves.toBe(true);
      expect(countPages()).toBe(3);
    });

    test('goes by the old name beyond the members it reads, even for a member', async () => {
      fake.state.maxPageSize = 1;

      for (let index = 0; index < 20; index += 1) {
        const login = `user-${index}`;

        fake.state.users.set(login, { id: 100 + index, login, password: 'x' });
        fake.state.orgMembers.add(login);
      }

      // Last in the list
      hideBehindOldName();

      await expect(ask()).resolves.toBe(false);
    });

    test('can’t tell while a renamed organization sends requests on', async () => {
      after(
        '/members/ada',
        () =>
          new Response(null, {
            status: 307,
            headers: { Location: '/api/v1/orgs/apex/members/ada' },
          }),
      );
      after('/members?page=1', () => new Response(null, { status: 307 }));

      await expect(ask()).resolves.toBeNull();
    });

    /**
     * Fill the organization with other members, listed after those already there.
     * @param {number} count Number.
     * @returns {void}
     */
    const addMembers = (count) => {
      for (let index = 0; index < count; index += 1) {
        const login = `user-${index}`;

        fake.state.users.set(login, { id: 1000 + index, login, password: 'x' });
        fake.state.orgMembers.add(login);
      }
    };

    /**
     * Take ada out of the organization.
     * @returns {void}
     */
    const leave = () => {
      fake.state.orgMembers.delete('ada');
      fake.state.publicMembers.delete('ada');
    };

    /**
     * Give the name ada to someone else.
     * @param {boolean} isMember Whether they are a member.
     * @returns {void}
     */
    const takeName = (isMember) => {
      fake.state.users.set('ada', { id: 99, login: 'ada', password: 'x' });

      if (isMember) {
        fake.state.orgMembers.add('ada');
      }
    };

    /**
     * Ways to have left that leave nothing to tell about ada but the list.
     * @type {[string, () => void][]}
     */
    const departures = [
      [
        'left and made their profile private',
        () => {
          leave();
          fake.state.privateUsers.add('ada');
        },
      ],
      ['deleted their account', () => deleteGiteaUser(fake.state, 'ada')],
      [
        'left and renamed, with the old name taken',
        () => {
          leave();
          renameGiteaUser(fake.state, 'ada', 'adele');
          takeName(false);
        },
      ],
    ];

    describe.each([501, 1001])('with %i other members', (count) => {
      /** Requests for the list: 11 pages leave too few to read it again, and 20 are the most. */
      const pages = count === 501 ? 11 : 20;

      test.each(departures)('says no of someone who %s', async (_, depart) => {
        addMembers(count);
        depart();
        fake.state.requests.length = 0;

        await expect(ask()).resolves.toBe(false);
        expect(countPages()).toBe(pages);
        // The name, its holder, the list and the organization
        expect(fake.state.requests).toHaveLength(pages + 3);
      });

      test('can’t tell about a member who has the name of someone renamed', async () => {
        addMembers(count);
        leave();
        renameGiteaUser(fake.state, 'ada', 'adele');
        takeName(true);

        await expect(ask()).resolves.toBeNull();
      });

      test('finds a renamed member in the pages read, whoever has their old name', async () => {
        renameGiteaUser(fake.state, 'ada', 'adele');
        takeName(false);
        addMembers(count);

        await expect(ask()).resolves.toBe(true);
      });

      test('can’t tell if the old name is sent where it can’t be followed', async () => {
        addMembers(count);
        leave();
        after(
          '/members/ada',
          () => new Response(null, { status: 307, headers: { Location: '/elsewhere' } }),
        );

        await expect(ask()).resolves.toBeNull();
      });

      test.each([
        ['the list changes', () => Response.json([], { headers: { 'X-Total-Count': '3' } })],
        ['a request fails', () => new Response(null, { status: 503 })],
      ])('can’t tell if %s while it’s read', async (_, answer) => {
        addMembers(count);
        leave();
        fake.state.privateUsers.add('ada');
        after('/members?page=5', answer);

        await expect(ask()).resolves.toBeNull();
      });

      test('can’t tell if the organization is hidden', async () => {
        addMembers(count);
        leave();
        fake.state.privateUsers.add('ada');
        // Only the organization itself, whose address ends with its name
        after('/api/v1/orgs/acme', () =>
          fake.state.requests.at(-1) === 'GET /api/v1/orgs/acme'
            ? new Response(null, { status: 404 })
            : undefined,
        );

        await expect(ask()).resolves.toBeNull();
      });
    });

    test('says a renamed member beyond 1,000 has left if their old name is taken', async () => {
      addMembers(1001);
      renameGiteaUser(fake.state, 'ada', 'adele');
      takeName(false);

      await expect(ask()).resolves.toBe(false);
    });

    test('sees only public members while the bot is outside the organization', async () => {
      fake.state.orgMembers.delete('cms-editor');
      renameGiteaUser(fake.state, 'ada', 'adele');
      await expect(ask()).resolves.toBe(true);

      fake.state.publicMembers.delete('adele');
      await expect(ask()).resolves.toBe(false);
    });

    test('can’t tell while a user can’t be looked up', async () => {
      fake.state.usersFail = true;

      await expect(ask()).resolves.toBeNull();
    });
  },
);

describe('a GitLab account that is blocked', () => {
  const ORIGIN = 'https://cms.example';
  /** @type {ReturnType<typeof createSite>} */
  let site;
  /** @type {any} */
  let state;
  /** @type {any} */
  let fake;
  /** @type {string} */
  let adminToken;
  /** @type {string} */
  let ruleId;

  beforeEach(async () => {
    const prehash = 'a'.repeat(43);
    const setUp = { username: 'admin', prehash, allow_origin: true };

    site = createSite({ gitProviders: [github, gitlab] });
    await createAdmin(site.send);
    // Signing in with the provider goes back to a CMS page on an allowed domain
    await site.send('POST', '/v1/setup/admin', {
      body: setUp,
      token: ADMIN_SECRET,
      origin: ORIGIN,
    });
    adminToken = (
      await (
        await site.send('POST', '/v1/auth/sign-in', { body: { username: 'admin', prehash } })
      ).json()
    ).session_token;
    ({ fake, state } = await gitlabHost.connect(site.send, {
      oauth: { client_id: 'oauth-app', client_secret: 'oauth-secret' },
    }));

    const saved = await site.send('PATCH', '/v1/settings', {
      body: {
        sign_up_rules: [{ type: 'gitlab_group', org: 'acme', role: 'editor' }],
        sign_in_methods: { gitlab: true },
        cms_page: `${ORIGIN}/admin/`,
      },
      token: adminToken,
      origin: ORIGIN,
    });

    ruleId = (await saved.json()).sign_up_rules[0].id;
  });

  afterEach(() => {
    fake.restore();
  });

  /**
   * Create ada as a member the rule let in, last checked long ago.
   * @returns {Promise<{ id: string, token: string }>} Member.
   */
  const createMember = async () => {
    const member = await createUser(site.send, adminToken, 'ada', 'editor');

    await replaceProviderAccount(site.db, {
      userId: member.id,
      provider: 'gitlab',
      externalId: '21',
      login: 'ada',
    });
    await insertRuleMember(site.db, member.id, ruleId);
    await site.db.run('UPDATE rule_member SET checked_at = 0');

    return member;
  };

  /**
   * Sign in with GitLab as ada.
   * @returns {Promise<URLSearchParams>} What the CMS is sent back with.
   */
  const signInWithGitLab = async () => {
    const start = await site.request(
      `/v1/auth/start/gitlab?${new URLSearchParams({
        redirect_uri: `${ORIGIN}/admin/`,
        state: 's',
        code_challenge: 'a'.repeat(43),
      })}`,
      { redirect: 'manual' },
    );
    const authorize = new URL(/** @type {string} */ (start.headers.get('location')));
    const [cookie] = start.headers.getSetCookie()[0].split('; ');

    state.oauthCodes.set('code-1', 21);

    const callback = await site.request(
      `/v1/auth/callback/gitlab?${new URLSearchParams({
        code: 'code-1',
        state: /** @type {string} */ (authorize.searchParams.get('state')),
      })}`,
      { redirect: 'manual', headers: { cookie } },
    );

    return new URL(/** @type {string} */ (callback.headers.get('location'))).searchParams;
  };

  test.each([
    ['blocked', 403],
    ['banned', 403],
    ['ldap_blocked', 403],
    ['deactivated', 200],
  ])('counts at the hourly check only if it isn’t %s', async (userState, status) => {
    const member = await createMember();

    state.users.get(21).state = userState;

    const response = await site.send('GET', '/v1/credentials', { token: member.token });

    expect(response.status).toBe(status);
  });

  test('isn’t turned away for a membership that isn’t active, as before', async () => {
    const member = await createMember();

    state.users.get(21).membershipState = 'awaiting';

    expect((await site.send('GET', '/v1/credentials', { token: member.token })).status).toBe(200);
  });

  test('is disabled though renamed, with the new name saved', async () => {
    const member = await createMember();

    Object.assign(state.users.get(21), { username: 'adele', state: 'blocked' });

    expect((await site.send('GET', '/v1/credentials', { token: member.token })).status).toBe(403);
    await expect(findRuleMember(site.db, 'gitlab', member.id)).resolves.toMatchObject({
      login: 'adele',
    });
  });

  test('can’t sign in as a member', async () => {
    await createMember();
    state.users.get(21).state = 'blocked';

    expect((await signInWithGitLab()).get('error')).toBe('not_invited');
    await expect(
      site.db.all('SELECT banned FROM "user" WHERE username = ?', ['ada']),
    ).resolves.toEqual([{ banned: 1 }]);
  });

  test('can’t sign up', async () => {
    state.users.get(21).state = 'blocked';

    expect((await signInWithGitLab()).get('error')).toBe('not_invited');
  });

  test.each([
    ['isn’t in it', () => state.groups.get('acme').delete(21), 'not_invited'],
    ['can’t see is there', () => state.groups.delete('acme'), 'provider_error'],
  ])('is told apart at sign-up from someone who %s', async (_, arrange, error) => {
    arrange();

    expect((await signInWithGitLab()).get('error')).toBe(error);
  });
});
