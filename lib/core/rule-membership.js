import { getSignUpRules } from './sign-in.js';
import { updateProviderLogin } from './store/provider-accounts.js';
import {
  deferRuleCheck,
  findRuleMember,
  isLastActiveAdmin,
  listStaleRuleMembers,
  touchRuleMember,
} from './store/users.js';
import { getTaskRunner } from './tasks.js';

/**
 * Whether the people sign-up rules let in still belong to the organization or group of their rule.
 * It’s checked again before the service gives them anything: anything their session asks for, live
 * updates, or a pull request merged for them at a set time.
 * @import { Database } from '../types.js';
 * @import { DataKeys } from './crypto/data-key.js';
 * @import { GitProvider, GroupUser, ProviderConnection } from './git-provider.js';
 * @import { SignUpRule } from './sign-in.js';
 */

/**
 * Whether someone still belongs to the group of their rule: they do, no longer do, the provider
 * couldn’t tell, e.g. while it’s down, or it can’t be asked about them at all, as their account
 * there isn’t linked any more, e.g. after a re-key, until an admin links it again or adopts them.
 * @typedef {'member' | 'lapsed' | 'unknown' | 'unlinked'} RuleMembership
 */

/**
 * How often the membership of someone a sign-up rule let in is checked again while they keep using
 * a session, besides every sign-in with the provider.
 */
const RULE_RECHECK_INTERVAL = 60 * 60 * 1000;

/**
 * How long to wait before asking the provider again after it couldn’t tell, so that during an
 * outage not every request waits for it and adds to its load.
 */
const RULE_RETRY_DELAY = 60 * 1000;

/**
 * Check whether a membership means someone is to be kept out, rather than let through, or waited
 * for.
 * @param {RuleMembership} membership Membership.
 * @returns {boolean} Result.
 */
export const isRefusedMembership = (membership) =>
  membership === 'lapsed' || membership === 'unlinked';

/**
 * Check again whether someone a sign-up rule let in still belongs to its group. A rule that has
 * been removed since no longer covers them.
 * @param {ProviderConnection} connection Connection to the provider.
 * @param {SignUpRule[]} rules The site’s sign-up rules.
 * @param {string} ruleId Rule that let them in.
 * @param {GroupUser} user Who they are on the provider.
 * @param {(login: string) => void} [onLogin] Function called with their username if it’s found to
 * be another.
 * @returns {Promise<RuleMembership>} Whether they still belong to the group.
 */
export const checkRuleMembership = async (connection, rules, ruleId, user, onLogin) => {
  const rule = rules.find(({ id }) => id === ruleId);

  if (!rule) {
    return 'lapsed';
  }

  const isMember = await connection.isGroupMember(rule.org, user, onLogin);

  if (isMember === null) {
    return 'unknown';
  }

  return isMember ? 'member' : 'lapsed';
};

/**
 * Get the membership of someone there is nobody to ask the provider about: no rule covers them, or
 * their account there isn’t linked.
 * @param {Database} db Database.
 * @param {string} userId User ID.
 * @param {object | undefined} member Their rule, if any.
 * @returns {Promise<RuleMembership>} Membership.
 */
const getMembershipWithoutAccount = async (db, userId, member) => {
  if (!member) {
    return 'member';
  }

  // Nobody can tell any more who they are on the provider. An admin is adopted on promotion, but
  // the last one who can sign in is never locked out, whatever the data
  return (await isLastActiveAdmin(db, userId)) ? 'member' : 'unlinked';
};

/**
 * Ask whether a user still belongs to the group of the sign-up rule that let them in, if a check is
 * due. See {@link checkRuleMember}.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string} userId User ID.
 * @param {() => Promise<DataKeys | null>} getKeys Function that gets the keys derived from the data
 * key, or `null` while it’s locked.
 * @returns {Promise<RuleMembership>} Whether they still belong to the group.
 */
const askRuleMember = async (db, provider, userId, getKeys) => {
  const member = await findRuleMember(db, provider.id, userId);

  // Whatever was found before, e.g. by a check made just now
  if (!member || member.login === null) {
    return getMembershipWithoutAccount(db, userId, member);
  }

  if ((member.checked_at ?? 0) > Date.now() - RULE_RECHECK_INTERVAL) {
    return 'member';
  }

  // Not asked again yet, which mustn’t pass for a confirmation: a scheduled publish waits
  if ((member.retry_at ?? 0) > Date.now()) {
    return 'unknown';
  }

  const keys = await getKeys();

  if (!keys) {
    return 'unknown';
  }

  const rules = await getSignUpRules(db, provider);
  /** @type {RuleMembership} */
  let membership;
  /** @type {string | undefined} */
  let renamedTo;

  try {
    const connection = await provider.connect(db, keys);

    if (!connection) {
      return 'unknown';
    }

    membership = await checkRuleMembership(
      connection,
      rules,
      member.rule_id,
      { id: /** @type {string} */ (member.external_id), login: member.login },
      (login) => {
        renamedTo = login;
      },
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to check the membership of a sign-up rule member', error);
    membership = 'unknown';
  }

  // Renamed on the provider, which the Users list and later checks should show
  if (renamedTo) {
    const externalId = /** @type {string} */ (member.external_id);

    await updateProviderLogin(db, provider.id, userId, renamedTo, externalId);
  }

  // An admin may have adopted, unlinked or linked them again while the provider was asked, and the
  // answer is about who they were then: it mustn’t disable them, nor count for their new account
  const current = await findRuleMember(db, provider.id, userId);

  if (!current || current.login === null) {
    return getMembershipWithoutAccount(db, userId, current);
  }

  if (current.external_id !== member.external_id || current.rule_id !== member.rule_id) {
    return 'unknown';
  }

  if (membership === 'member') {
    await touchRuleMember(db, userId);
  } else if (membership === 'unknown') {
    await deferRuleCheck(db, userId, Date.now() + RULE_RETRY_DELAY);
  }

  return membership;
};

/**
 * Check again, at most every hour, whether a user still belongs to the group of the sign-up rule
 * that let them in. Someone an admin created or adopted has no rule, and counts as a member. While
 * the provider can’t tell, it’s asked at most every minute, and the answer stays `unknown`. Calls
 * made while a check is in progress get its answer.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string} userId User ID.
 * @param {() => Promise<DataKeys | null>} getKeys Function that gets the keys derived from the data
 * key, only called if the provider has to be asked, or `null` while it’s locked.
 * @returns {Promise<RuleMembership>} Whether they still belong to the group.
 */
export const checkRuleMember = (db, provider, userId, getKeys) =>
  // Requests arriving together wait for one answer, rather than each asking the provider
  getTaskRunner(db).runOnce(`rule-check:${userId}`, () =>
    askRuleMember(db, provider, userId, getKeys),
  );

/**
 * Check which of some users a sign-up rule let in are to be kept out, asking only about those due a
 * check, one at a time, to go easy on the provider. Each is reported as soon as their own answer is
 * in, as the provider may take long over another, and one that can’t be checked doesn’t stop the
 * others.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {GitProvider} args.provider The site’s Git provider.
 * @param {string[]} args.userIds Users.
 * @param {() => Promise<DataKeys | null>} args.getKeys Function that gets the keys derived from the
 * data key, or `null` while it’s locked.
 * @param {(userId: string) => Promise<void>} args.onRefused Function called for each to keep out.
 * @returns {Promise<void>}
 */
export const checkRuleMembers = async (db, { provider, userIds, getKeys, onRefused }) => {
  const due = await listStaleRuleMembers(
    db,
    provider.id,
    userIds,
    Date.now() - RULE_RECHECK_INTERVAL,
  );

  // eslint-disable-next-line no-restricted-syntax
  for (const userId of due) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (isRefusedMembership(await checkRuleMember(db, provider, userId, getKeys))) {
        // eslint-disable-next-line no-await-in-loop
        await onRefused(userId);
      }
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to check the membership of a sign-up rule member', error);
    }
  }
};
