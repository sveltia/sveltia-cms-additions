import { logAudit } from '../audit.js';
import { checkRuleMember } from '../rule-membership.js';
import { touchRuleMember, updateUserAccessUnlessLastAdmin } from '../store/users.js';
import { getTaskRunner } from '../tasks.js';

import { cutOffUser, endUserAccess } from './access.js';
import { findUserById, getUserDisabledError } from './users.js';

import { requireDataKeys } from './index.js';

/**
 * What a request does about someone a sign-up rule let in who no longer belongs to its
 * organization, or can’t be checked against it any more.
 * @import { Context } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Get the key the cut-off of a member is shared under.
 * @param {string} userId User ID.
 * @returns {string} Key.
 */
const getDisableKey = (userId) => `rule-disable:${userId}`;

/**
 * Disable a member and cut them off, as {@link disableLapsedMember} does once at a time.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
const disableAndCutOff = async (c, platform, userId) => {
  const db = c.get('db');
  // Disabled already, e.g. by an admin meanwhile, they may not have been cut off yet all the same
  const wasDisabled = !!(await findUserById(db, userId))?.banned;

  if (!(await updateUserAccessUnlessLastAdmin(db, userId, { banned: true }))) {
    return;
  }

  // Recorded at once, as it has happened whether or not what follows succeeds
  if (!wasDisabled) {
    await logAudit(db, { action: 'user.rule_disable', target: userId });
  }

  // No later request gets as far as here once they’re disabled, so a failure is tried again now
  try {
    await cutOffUser(c, platform, userId);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to cut off a sign-up rule member, trying again', error);
    await cutOffUser(c, platform, userId);
  }
};

/**
 * Disable someone a sign-up rule let in who no longer belongs to the organization, ending their
 * access, unless they are the last admin who can sign in: then their account stays as it is. Calls
 * made meanwhile wait for the same cut-off.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
export const disableLapsedMember = (c, platform, userId) =>
  getTaskRunner(c.get('db')).runOnce(getDisableKey(userId), () =>
    disableAndCutOff(c, platform, userId),
  );

/**
 * Check again, at most every hour, that someone a sign-up rule let in still belongs to the
 * organization, when they keep using a session, or sign in with a password, rather than signing in
 * with the provider again.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 * @throws {HttpError} If they no longer belong to it, and have been disabled, or their account on
 * the provider isn’t linked any more, and their access has ended.
 */
export const recheckRuleMember = async (c, platform, userId) => {
  const db = c.get('db');
  // One being disabled has been found to have left, so the provider needn’t be asked again
  const membership = getTaskRunner(db).isRunning(getDisableKey(userId))
    ? 'lapsed'
    : await checkRuleMember(db, c.get('gitProvider'), userId, () => requireDataKeys(c));

  // Refused rather than disabled, so linking or adopting them is all it takes to let them back in.
  // The Git tokens are dealt with by whatever unlinked the account
  if (membership === 'unlinked') {
    await endUserAccess(c, platform, userId);

    throw getUserDisabledError(
      'This account is no longer linked to an account on the Git provider. Ask an admin to link ' +
        'it again.',
    );
  }

  // If the provider couldn’t tell, the session keeps working until it can
  if (membership !== 'lapsed') {
    return;
  }

  await disableLapsedMember(c, platform, userId);

  if ((await findUserById(db, userId))?.banned) {
    throw getUserDisabledError();
  }

  // Kept as the last admin: checked again in an hour, not at every request
  await touchRuleMember(db, userId);
};
