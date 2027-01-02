import { afterEach, describe, expect, test, vi } from 'vitest';

import { checkRuleMembers } from './rule-membership.js';
import { findRuleMember, listStaleRuleMembers } from './store/users.js';

vi.mock('./store/users.js', () => ({
  deferRuleCheck: vi.fn(),
  findRuleMember: vi.fn(),
  isLastActiveAdmin: vi.fn(async () => false),
  listStaleRuleMembers: vi.fn(),
  touchRuleMember: vi.fn(),
}));

/** A member whose account on the provider isn’t linked, who is kept out without asking it. */
const UNLINKED = { rule_id: 'r', checked_at: 0, retry_at: null, login: null };

/**
 * Check some members, with no database or provider but what the store is made to answer.
 * @param {string[]} userIds Users due a check.
 * @param {(userId: string) => Promise<void>} onRefused Function called for each to keep out.
 * @returns {Promise<void>}
 */
const check = (userIds, onRefused) => {
  vi.mocked(listStaleRuleMembers).mockResolvedValue(userIds);

  return checkRuleMembers(/** @type {any} */ ({}), {
    provider: /** @type {any} */ ({ id: 'github' }),
    userIds,
    getKeys: async () => null,
    onRefused,
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('checkRuleMembers()', () => {
  test('checks the others if checking one fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onRefused = vi.fn(async () => {});

    vi.mocked(findRuleMember).mockRejectedValueOnce(new Error('unavailable'));
    vi.mocked(findRuleMember).mockResolvedValue(UNLINKED);
    await check(['u', 'v'], onRefused);

    expect(onRefused.mock.calls).toEqual([['v']]);
    expect(error).toHaveBeenCalled();
  });

  test('reports each as soon as their own answer is in', async () => {
    const onRefused = vi.fn(async () => {});

    vi.mocked(findRuleMember).mockResolvedValueOnce(UNLINKED);
    vi.mocked(findRuleMember).mockReturnValue(new Promise(() => {}));
    check(['w', 'x'], onRefused);

    await vi.waitFor(() => expect(onRefused).toHaveBeenCalledWith('w'));
  });
});
