import { revokeGitTokensForRequest } from '../git-tokens.js';
import { deleteUserTickets } from '../store/locks.js';
import { deletePresenceRows } from '../store/presence.js';

import { forgetPendingFlows } from './flows.js';

import { getInternalAdapter, requireDataKeys } from './index.js';

/**
 * Taking away what a user has been given: sessions, sign-ins in progress, connections and Git
 * tokens.
 * @import { Context } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * End a user’s access everywhere: their sessions, but for the one to keep, e.g. the current one
 * after a password change, their sign-ins in progress, and their CMS tabs’ connections, which carry
 * the role they were opened with.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string} userId User ID.
 * @param {object} [options] Options.
 * @param {boolean} [options.sessions] Whether to end their sessions. A role change keeps them, and
 * a password change has ended the others already.
 * @returns {Promise<void>}
 */
export const endUserAccess = async (c, platform, userId, { sessions = true } = {}) => {
  if (sessions) {
    await (await getInternalAdapter(c, platform)).deleteUserSessions(userId);
  }

  await forgetPendingFlows(c.get('db'), userId);
  // A ticket carries the role it was issued with, so one not used yet mustn’t open a connection
  await deleteUserTickets(c.get('db'), userId);
  // Their tabs’ heartbeats, where there are no live updates, so their locks get the grace period
  await deletePresenceRows(c.get('db'), { userId });
  await platform.realtime?.disconnectUser(c.env, userId);
};

/**
 * Cut a user off: end their access with {@link endUserAccess}, then revoke their Git tokens. In
 * that order, a tab or a session it ends can’t be handed a new token while the old ones are
 * revoked.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string} userId User ID.
 * @param {object} [options] Options.
 * @param {boolean} [options.sessions] Whether to end their sessions; see {@link endUserAccess}.
 * @param {'all' | 'installation' | 'none'} [options.tokens] Which of their Git tokens to revoke:
 * all of them, only the minted ones, e.g. after a role change, which doesn’t change what their own
 * token can do, or none.
 * @returns {Promise<void>}
 * @throws {HttpError} If the tokens are to be revoked but the data key is unavailable.
 */
export const cutOffUser = async (c, platform, userId, { sessions = true, tokens = 'all' } = {}) => {
  await endUserAccess(c, platform, userId, { sessions });

  if (tokens !== 'none') {
    await revokeGitTokensForRequest(c, platform, await requireDataKeys(c), {
      userId,
      ...(tokens === 'installation' ? { kind: /** @type {const} */ ('installation') } : {}),
    });
  }
};
