import { toPublicUser } from './auth/users.js';
import { getDataKeyState } from './crypto/data-key.js';
import { tokensExpire } from './git-provider.js';
import { HttpError } from './http/errors.js';
import { findUsableIssuedToken, openIssuedToken, sealIssuedToken } from './issued-tokens.js';
import { getUserToken } from './provider-accounts.js';
import { deleteJobRow, getJobRow, putJobRow } from './store/jobs.js';
import { deleteProviderAccounts, deleteRefreshToken } from './store/provider-accounts.js';
import {
  countPendingRevocations,
  deleteExpiredTokens,
  deleteUserTokens,
  findStrandedTokenUsers,
  getNextTokenExpiry,
  hasLiveUserToken,
  insertToken,
  listPendingRevocations,
  listTokenIds,
  markExpiredTokensForRevocation,
  markTokenForRevocation,
  markTokenRevoked,
  markTokensForRevocation,
  markUserTokensForRevocation,
  markUserTokensRevoked,
} from './store/tokens.js';
import { findUserRow, sessionExists } from './store/users.js';
import {
  ALL_ROLES,
  countPendingRotations,
  requestTokenRotation,
  rotatePendingTokens,
  usesStoredTokens,
} from './stored-tokens.js';

/**
 * @import { Database, DataKeys } from '../types.js';
 * @import { GitProvider } from './git-provider.js';
 * @import { TokenTarget } from './store/tokens.js';
 */

/**
 * Git token handed to the CMS.
 * @typedef {object} GitToken
 * @property {'installation' | 'user'} kind Token kind: a token the service minted, limited to the
 * repository and the role, or the user’s own token on the provider, for someone who signed in
 * with it.
 * @property {string} provider Git provider, e.g. `github`, whose backend the CMS uses the token
 * with.
 * @property {string} token Token.
 * @property {string} expires_at Expiry, as ISO 8601.
 * @property {string} repository Repository, as `owner/name`.
 * @property {Record<string, string>} permissions Granted permissions.
 */

/**
 * Most tokens revoked in one go. Workers on the Free plan may make 50 outgoing requests per invocation.
 */
const REVOCATION_BATCH_SIZE = 40;

/**
 * Check whether a user may still have a token for a session and role: the session hasn’t ended,
 * and the user isn’t disabled and still has the role.
 * @param {Database} db Database.
 * @param {{ userId: string, sessionId: string, role: string }} args Arguments.
 * @returns {Promise<boolean>} Result.
 */
const isStillEntitled = async (db, { userId, sessionId, role }) => {
  const [user, session] = await Promise.all([
    findUserRow(db, { id: userId }),
    sessionExists(db, sessionId),
  ]);

  // The role as the session sees it, an unknown one counting as a viewer’s
  return !!user && !user.banned && toPublicUser(user).role === role && session;
};

/**
 * Make the Git token handed to the CMS for a token the service minted, or one stored for a role.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {object} token Token.
 * @param {string} token.token Token.
 * @param {string} token.expiresAt Expiry, as ISO 8601.
 * @param {string} token.repository Repository, as `owner/name`.
 * @param {Record<string, string>} token.permissions Granted permissions.
 * @returns {GitToken} Git token.
 */
const toGitToken = (provider, { token, expiresAt, repository, permissions }) => ({
  kind: 'installation',
  provider: provider.id,
  token,
  expires_at: expiresAt,
  repository,
  permissions,
});

/**
 * Count the stored tokens waiting to be rotated, which only a provider that stores them has.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<number>} Number of rotations.
 */
const countPendingStoredRotations = async (db, provider) =>
  usesStoredTokens(provider) ? countPendingRotations(db) : 0;

/**
 * Forget the tokens that have expired. A minted token that’s still usable after that, as the
 * provider’s tokens don’t expire on their own, is marked for revocation instead, and kept until
 * it’s revoked.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {number} now Current time.
 * @param {object} [options] Options.
 * @param {boolean} [options.keepPending] Whether to keep every token waiting to be revoked; see
 * {@link deleteExpiredTokens}.
 * @returns {Promise<number>} Number of tokens just marked for revocation.
 */
const pruneTokens = async (db, provider, now, { keepPending = false } = {}) => {
  if (tokensExpire(provider)) {
    await deleteExpiredTokens(db, now, { keepPending });

    return 0;
  }

  const marked = await markExpiredTokensForRevocation(db, now);

  await deleteExpiredTokens(db, now, { keepPending: keepPending || 'installation' });

  return marked;
};

/**
 * Name of the job that retries the token revocations.
 */
const TOKEN_REVOCATION_JOB = 'token_revocation';

/**
 * How long after a request the token revocations it couldn’t make are tried again.
 */
const TOKEN_REVOCATION_DELAY = 60 * 1000;

/**
 * Longest wait between two attempts, while the provider keeps failing.
 */
const MAX_TOKEN_REVOCATION_DELAY = 15 * 60 * 1000;

/**
 * How long overdue a retry can be before it’s scheduled again, e.g. as a run gave up after failing.
 */
const OVERDUE_AFTER = 60 * 60 * 1000;

/**
 * Schedule the next run of the token revocations.
 * @param {Database} db Database.
 * @param {number} dueAt Time of the run.
 * @param {number} attempts Number of attempts that have failed in a row.
 * @returns {Promise<void>}
 */
const putTokenRevocationJob = (db, dueAt, attempts) =>
  putJobRow(db, { name: TOKEN_REVOCATION_JOB, due_at: dueAt, attempts });

/**
 * Schedule a run of the token revocations in a minute, or by a given time, unless one is scheduled
 * already by then.
 * @param {Database} db Database.
 * @param {object} [options] Options.
 * @param {number} [options.by] Time to run them by, e.g. when a token that doesn’t expire on its
 * own is no longer handed out. Default: in a minute.
 * @returns {Promise<number | null>} Time of the run, if this call scheduled it.
 */
export const scheduleTokenRevocation = async (db, { by } = {}) => {
  const scheduled = await getJobRow(db, TOKEN_REVOCATION_JOB);
  const at = by ?? Date.now() + TOKEN_REVOCATION_DELAY;

  // A retry backing off isn’t brought forward by more revocations, only by a deadline
  if (
    scheduled &&
    scheduled.due_at >= Date.now() - OVERDUE_AFTER &&
    (by === undefined || scheduled.due_at <= by)
  ) {
    return null;
  }

  await putTokenRevocationJob(db, at, 0);

  return at;
};

/**
 * Get a Git token for a user’s session, reusing the last one while it has enough time left, or
 * minting a new one limited to the site’s repository and the user’s role. Every token is recorded,
 * encrypted, so it can be revoked later.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {object} args Arguments.
 * @param {string} args.userId User ID.
 * @param {string} args.sessionId Session ID.
 * @param {string} args.role User’s role.
 * @param {() => Promise<{ token: string, expires_at: string } | null>} [args.refreshUserToken]
 * Function that refreshes the user’s own token one call at a time. Someone who signed in with the
 * provider gets that token instead of a minted one, until it can’t be refreshed.
 * @param {(at: number) => Promise<void>} [args.wakeAt] Function that asks the platform to run the
 * jobs by a time, which revoke a minted token that doesn’t expire on its own once it’s no longer
 * handed out.
 * @returns {Promise<GitToken | null>} Token, or `null` if the provider isn’t set up.
 */
export const getGitToken = async (
  db,
  keys,
  provider,
  { userId, sessionId, role, refreshUserToken, wakeAt },
) => {
  const connection = await provider.connect(db, keys);

  if (!connection) {
    return null;
  }

  const { repository } = connection;
  const permissions = connection.getPermissions(role);

  const userToken = refreshUserToken
    ? await getUserToken(db, keys, provider.id, userId, refreshUserToken)
    : null;

  // The provider decides what the user can do with their own token
  if (userToken) {
    return { kind: 'user', provider: provider.id, ...userToken, repository, permissions: {} };
  }

  // A stored token is shared by everyone with the role, so it isn’t recorded per session: it’s
  // rotated instead of revoked. It’s handed out for a while, so the CMS asks again, and the user’s
  // access is checked again, before long
  if (usesStoredTokens(provider)) {
    return toGitToken(provider, await connection.issueToken(role, { tokenId: '' }));
  }

  const existing = await findUsableIssuedToken(db, keys, { sessionId, role });

  if (existing) {
    return toGitToken(provider, { ...existing, repository, permissions });
  }

  const id = crypto.randomUUID();
  const minted = await connection.issueToken(role, { tokenId: id });

  await insertToken(db, {
    id,
    user_id: userId,
    session_id: sessionId,
    kind: 'installation',
    role,
    ...(await sealIssuedToken(keys, id, minted.token)),
    issued_at: Date.now(),
    expires_at: Date.parse(minted.expiresAt),
  });

  // Minting waits for the provider, and other requests can run meanwhile: one may have disabled the
  // user, changed their role or ended the session, marking their tokens for revocation before this
  // one was stored. Such a token is revoked rather than handed out
  if (!(await isStillEntitled(db, { userId, sessionId, role }))) {
    if (
      await provider.revokeToken(minted.token, { tokenId: id, role, connection }).catch(() => false)
    ) {
      await markTokenRevoked(db, id);
    } else {
      await markTokenForRevocation(db, id);
    }

    throw new HttpError(401, 'unauthenticated', 'Your access has changed. Sign in again.');
  }

  // Tokens are only kept while they could still be used, but those waiting to be revoked are left
  // to `revokePendingTokens`
  const marked = await pruneTokens(db, provider, Date.now(), { keepPending: true });

  // A token that doesn’t expire on its own is revoked once it’s no longer handed out, and those just
  // marked for revocation, e.g. the one this replaces, right away. A retry backing off, while the
  // provider is down, isn’t brought forward by tokens marked before
  if (!tokensExpire(provider)) {
    const at = await scheduleTokenRevocation(db, {
      by: marked ? Date.now() + TOKEN_REVOCATION_DELAY : Date.parse(minted.expiresAt),
    });

    if (at !== null) {
      await wakeAt?.(at);
    }
  }

  return toGitToken(provider, minted);
};

/**
 * Revoke the tokens marked for revocation.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {object} [options] Options.
 * @param {boolean} [options.sweep] Whether to also revoke the minted tokens the service no longer
 * knows of, for a provider whose tokens don’t expire, which the scheduled runs do.
 * @returns {Promise<number>} Number of tokens still pending, to be retried later.
 */
export const revokePendingTokens = async (db, keys, provider, { sweep = false } = {}) => {
  const now = Date.now();
  // Stored tokens are rotated rather than revoked, and wait with the revocations
  const pendingRotations = usesStoredTokens(provider)
    ? await rotatePendingTokens(db, keys, provider)
    : 0;

  // A user’s authorization of the service outlives their access token, which can’t revoke it once
  // it has expired: the refresh token that would bring it back is dropped instead, unless they have
  // signed in with the provider again since, which has stored a new one
  const stranded = await findStrandedTokenUsers(db, now);

  await Promise.all(stranded.map((userId) => deleteRefreshToken(db, provider.id, userId)));

  // Expired tokens no longer need revoking, unless the provider’s don’t expire on their own
  await pruneTokens(db, provider, now);

  const rows = await listPendingRevocations(db, REVOCATION_BATCH_SIZE);
  const expire = tokensExpire(provider);

  // Revoking a user’s own token takes the service’s OAuth credentials, and a provider whose tokens
  // don’t expire may need the connection to revoke them, and to find those it no longer knows of
  const connection =
    !expire || rows.some(({ kind }) => kind === 'user') ? await provider.connect(db, keys) : null;

  await Promise.all(
    rows.map(async ({ id, user_id: userId, kind, role, token_ciphertext: ciphertext }) => {
      const token = await openIssuedToken(keys, id, ciphertext);
      /** @type {boolean} */
      let revoked;

      if (kind === 'installation' && !expire) {
        // The provider finds the token by its ID, so it’s revoked even if it can’t be decrypted
        revoked = await provider.revokeToken(token ?? '', { tokenId: id, role, connection });
      } else if (!token) {
        // A token that can’t be decrypted any more, after a re-key, can only expire on its own
        revoked = true;
      } else if (kind === 'user') {
        // This revokes the user’s authorization of the service, and with it every token it issued
        // them. Without the connection, e.g. while it’s being replaced, it waits for it to be set
        // up again
        revoked = connection ? await connection.signIn.revokeGrant(token) : false;

        if (revoked) {
          await deleteRefreshToken(db, provider.id, userId);
          // The grant took every token it issued with it, including any newer one, e.g. from a
          // sign-in while this revocation was waiting, which mustn’t be handed out any more
          await markUserTokensRevoked(db, userId);
        }
      } else {
        revoked = await provider.revokeToken(token, { tokenId: id, role, connection });
      }

      if (revoked) {
        await markTokenRevoked(db, id);
      }
    }),
  );

  // Only once the revocations are recorded, so the sweep can tell the tokens it no longer knows of,
  // and only after a small batch, which leaves the requests it takes. A sweep that fails or is
  // left out runs again on a later run
  if (sweep && !expire && connection?.sweepTokens && rows.length <= REVOCATION_BATCH_SIZE / 2) {
    const known = await listTokenIds(db);

    await connection.sweepTokens((tokenId) => known.has(tokenId)).catch(() => undefined);
  }

  return (await countPendingRevocations(db)) + pendingRotations;
};

/**
 * Mark tokens for revocation and revoke as many as possible right away. Tokens that couldn’t be
 * revoked, e.g. because the provider was unreachable, stay pending for {@link revokePendingTokens}.
 * @param {Database} db Database.
 * @param {DataKeys | undefined} keys Keys derived from the data key. Without them, the tokens are
 * only marked, and expire on their own within an hour.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {TokenTarget} target Whose tokens to revoke: a user’s, a session’s, or everyone’s, e.g.
 * before the GitHub App is replaced. With `kind`, only the user’s tokens of that kind are, e.g.
 * the minted ones after a role change, which doesn’t change what their own token can do.
 * @returns {Promise<number>} Number of tokens still pending.
 */
const revokeGitTokens = async (db, keys, provider, target) => {
  // A stored token can’t be revoked for one person, who may have it still, whether it was handed
  // to them a minute or a week ago: every one of them is rotated, unless only a session ended, or
  // only the user’s own token is concerned. A role change rotates the token of the role the user
  // had, which is among them
  if (usesStoredTokens(provider) && !('sessionId' in target) && target.kind !== 'user') {
    await requestTokenRotation(db, undefined, provider, ALL_ROLES);
  }

  await markTokensForRevocation(db, target, { includeExpired: !tokensExpire(provider) });

  // A user whose own token has expired has nothing left to revoke, but their refresh token would
  // bring one back: it’s dropped instead
  if ('userId' in target && target.kind !== 'installation') {
    if (!(await hasLiveUserToken(db, target.userId))) {
      await deleteRefreshToken(db, provider.id, target.userId);
    }
  }

  if (keys) {
    return revokePendingTokens(db, keys, provider);
  }

  // Without the data key, a rotation waits for the jobs; a minted token expires on its own
  return countPendingStoredRotations(db, provider);
};

/**
 * Let go of what ties the users to the previous instance before the service moves to another one of
 * the Git host, e.g. from a self-managed GitLab to GitLab.com. Their own tokens are revoked with the
 * current connection, to the instance they came from, where it can be reached, and forgotten either
 * way, so none is ever sent to the new instance, which an admin chose but the users didn’t. Their
 * accounts there are unlinked too, refresh tokens included: they’re known by their numeric user
 * IDs, which on the new instance belong to other people. An admin links them again by username,
 * which the new instance looks up.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitProvider} provider The site’s Git provider, still connected to the previous instance.
 * @returns {Promise<void>}
 */
export const leaveInstance = async (db, keys, provider) => {
  await markUserTokensForRevocation(db);

  try {
    await revokePendingTokens(db, keys, provider);
  } catch {
    // The previous instance may be gone; the tokens are forgotten anyway
  }

  await deleteUserTokens(db);
  await deleteProviderAccounts(db, provider.id);
};

/**
 * Retry revoking the pending tokens, if a retry is due, backing off up to 15 minutes between
 * attempts while the provider keeps failing. GitHub’s tokens expire within an hour anyway, so the
 * retries stop on their own. Those of a provider whose tokens don’t expire are tried until they’re
 * revoked, and the next run is due by the time the next token is no longer handed out.
 * @param {Database} db Database.
 * @param {string | undefined} adminSecret `ADMIN_SECRET`, which unlocks the data key.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<void>}
 */
export const retryTokenRevocation = async (db, adminSecret, provider) => {
  const job = await getJobRow(db, TOKEN_REVOCATION_JOB);

  if (!job || job.due_at > Date.now()) {
    return;
  }

  const { attempts } = job;
  /** @type {number} */
  let pending;
  let unlocked = false;

  try {
    const state = await getDataKeyState(db, adminSecret);

    unlocked = state.status === 'ok';

    // Without the data key, e.g. while the admin secret is being replaced, the tokens can’t be
    // decrypted to revoke them; they wait for it rather than being given up on
    pending =
      state.status === 'ok'
        ? await revokePendingTokens(db, state.keys, provider, { sweep: true })
        : (await countPendingRevocations(db)) + (await countPendingStoredRotations(db, provider));
  } catch {
    // Tried again in a while; the other jobs run meanwhile
    await putTokenRevocationJob(db, Date.now() + MAX_TOKEN_REVOCATION_DELAY, attempts + 1);

    return;
  }

  const nextExpiry = tokensExpire(provider) ? null : await getNextTokenExpiry(db);

  if (!pending && nextExpiry === null) {
    await deleteJobRow(db, TOKEN_REVOCATION_JOB);

    return;
  }

  // Never in the past: a token past its expiry is only marked once the data key is unlocked
  const expiryRun =
    nextExpiry === null ? null : Math.max(nextExpiry, Date.now() + TOKEN_REVOCATION_DELAY);

  if (!pending && unlocked) {
    await putTokenRevocationJob(db, /** @type {number} */ (expiryRun), 0);

    return;
  }

  // Tokens still pending, or waiting for the data key to be retired, are retried with a backoff
  const retryAt =
    Date.now() + Math.min(2 ** (attempts + 1) * 60 * 1000, MAX_TOKEN_REVOCATION_DELAY);

  await putTokenRevocationJob(
    db,
    unlocked && expiryRun !== null ? Math.min(retryAt, expiryRun) : retryAt,
    attempts + 1,
  );
};

/**
 * Revoke a user’s or a session’s Git tokens on behalf of a request, and schedule a retry for
 * any that couldn’t be revoked right away.
 * @param {import('hono').Context<import('../types.js').AppEnv>} c Hono context.
 * @param {import('../types.js').Platform} platform Platform services.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {Parameters<typeof revokeGitTokens>[3]} target Whose tokens to revoke; see
 * {@link revokeGitTokens}.
 * @returns {Promise<void>}
 */
export const revokeGitTokensForRequest = async (c, platform, keys, target) => {
  if ((await revokeGitTokens(c.get('db'), keys, c.get('gitProvider'), target)) > 0) {
    const at = await scheduleTokenRevocation(c.get('db'));

    if (at !== null) {
      await platform.scheduler.wakeAt(c.env, at);
    }
  }
};
