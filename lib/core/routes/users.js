import { auditRequest } from '../audit.js';
import { cutOffUser, endUserAccess } from '../auth/access.js';
import { forgetPendingFlows } from '../auth/flows.js';
import { getAuth, getInternalAdapter, requireDataKeys } from '../auth/index.js';
import { requireSessionUnder } from '../auth/session.js';
import {
  assertNotLastAdmin,
  changeUserAccess,
  claimProviderAccountForNewUser,
  createUser,
  deleteUser,
  requireUser,
  resolveEmailChange,
  setPassword,
  toPublicUser,
  validateEmail,
  validateName,
  validatePrehash,
  validateRole,
  validateUsername,
} from '../auth/users.js';
import { getErrorCode, getProviderNotSetUpError } from '../git-provider.js';
import { revokeGitTokensForRequest } from '../git-tokens.js';
import { readJson } from '../http/body.js';
import { getNothingToChangeError, HttpError } from '../http/errors.js';
import { claimProviderAccount } from '../provider-accounts.js';
import { EMAIL_SIGN_IN_METHOD, isEmailSignInOn } from '../sign-in.js';
import { deleteProviderAccount, findProviderAccountRow } from '../store/provider-accounts.js';
import { countPendingRevocationsByUser } from '../store/tokens.js';
import { deleteRuleMember, listUserRows } from '../store/users.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 * @import { UserRow } from '../auth/users.js';
 * @import { ProviderAccount } from '../store/provider-accounts.js';
 */

/**
 * Look up the user on the provider an admin names, to bind the account to their immutable ID there.
 * @param {Context<AppEnv>} c Hono context.
 * @param {unknown} login Username on the provider.
 * @returns {Promise<{ externalId: string, login: string }>} User on the provider.
 * @throws {HttpError} If there is no such user, or the provider isn’t set up.
 */
const resolveProviderLogin = async (c, login) => {
  const provider = c.get('gitProvider');

  if (typeof login !== 'string' || !provider.isValidLogin(login)) {
    throw new HttpError(
      400,
      getErrorCode(provider, 'invalid_provider_login'),
      'This is not a valid username.',
    );
  }

  const connection = await provider.connect(c.get('db'), await requireDataKeys(c));

  if (!connection) {
    throw getProviderNotSetUpError(provider);
  }

  const providerUser = await connection.findUser(login);

  if (!providerUser) {
    throw new HttpError(
      400,
      getErrorCode(provider, 'provider_user_not_found'),
      'There is no user with this name.',
    );
  }

  return { externalId: providerUser.id, login: providerUser.login };
};

/**
 * Better Auth’s internal adapter.
 * @typedef {Awaited<ReturnType<typeof getInternalAdapter>>} InternalAdapter
 */

/**
 * A change an admin asks for to a user, checked.
 * @typedef {object} UserUpdate
 * @property {Record<string, any>} changes Name, email, role and whether the user is disabled, as
 * they are stored.
 * @property {boolean} accountChanged Whether the account on the provider the user signs in with is
 * named, or forgotten.
 * @property {{ externalId: string, login: string } | null} account Account on the provider to name,
 * if any.
 * @property {ProviderAccount | null} previousAccount Account on the provider the user had, if it’s
 * named or forgotten.
 * @property {boolean} adopted Whether someone a sign-up rule let in becomes an ordinary account.
 */

/**
 * Check a change an admin asks for to a user, before anything is changed.
 * @param {Context<AppEnv>} c Hono context.
 * @param {InternalAdapter} internalAdapter Better Auth’s internal adapter.
 * @param {UserRow} target User to change.
 * @param {Record<string, any>} body Request body.
 * @returns {Promise<UserUpdate>} Checked change.
 * @throws {HttpError} If there is nothing to change, or the change is invalid or not allowed.
 */
const validateUserUpdate = async (c, internalAdapter, target, body) => {
  const db = c.get('db');
  /** @type {Record<string, any>} */
  const changes = {};

  if ('name' in body) {
    changes.name = validateName(body.name);
  }

  if ('email' in body) {
    changes.email = await resolveEmailChange(internalAdapter, target, body.email);
  }

  if ('role' in body) {
    changes.role = validateRole(body.role);
  }

  if ('disabled' in body) {
    if (typeof body.disabled !== 'boolean') {
      throw new HttpError(400, 'invalid_body', '`disabled` must be a boolean.');
    }

    if (body.disabled && target.id === c.get('user').id) {
      throw new HttpError(409, 'cannot_disable_self', 'You can’t disable your own account.');
    }

    changes.banned = body.disabled;
  }

  const provider = c.get('gitProvider');
  const accountChanged = provider.id in body;
  // A rule never makes anyone an admin, and an admin isn’t checked against one: promoting someone
  // a rule let in adopts them
  const adopted = body.adopted === true || changes.role === 'admin';

  if (!Object.keys(changes).length && !accountChanged && !adopted) {
    throw getNothingToChangeError();
  }

  // Everything that waits on something else, e.g. the provider, is done before checking and
  // changing anything, so no other request can slip in between, e.g. another admin demoting this
  // one
  // Needed to revoke tokens afterwards, so a change that does fails before anything is changed
  if (changes.banned || changes.role || accountChanged) {
    await requireDataKeys(c);
  }

  const previousAccount = accountChanged
    ? await findProviderAccountRow(db, provider.id, { userId: target.id })
    : null;
  const account =
    accountChanged && body[provider.id] !== null
      ? await resolveProviderLogin(c, body[provider.id])
      : null;

  if (account) {
    const owner = await findProviderAccountRow(db, provider.id, {
      externalId: account.externalId,
    });

    if (owner && owner.user_id !== target.id) {
      throw new HttpError(
        409,
        getErrorCode(provider, 'provider_account_taken'),
        `Another user signs in with this ${provider.label} account.`,
      );
    }
  }

  if ((changes.role && changes.role !== 'admin') || changes.banned) {
    await assertNotLastAdmin(db, target);
  }

  return { changes, accountChanged, account, previousAccount, adopted };
};

/**
 * Make a change to a user, checked with {@link validateUserUpdate}, and end what the user’s access
 * as it was let them do.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {InternalAdapter} internalAdapter Better Auth’s internal adapter.
 * @param {UserRow} target User to change.
 * @param {UserUpdate} update Change.
 * @returns {Promise<void>}
 * @throws {HttpError} If the user is the last active admin, or has been deleted meanwhile.
 */
const applyUserUpdate = async (
  c,
  platform,
  internalAdapter,
  target,
  { changes, accountChanged, account, previousAccount, adopted },
) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');
  const { role, banned, ...otherChanges } = changes;

  // The name and the email, checked already, go first, so a refused role change leaves nothing
  // half done but them
  if (Object.keys(otherChanges).length) {
    await internalAdapter.updateUser(target.id, otherChanges);
  }

  // A sign-in link sent to the old address mustn’t work any more, even if the rest is refused
  if (changes.email !== undefined && changes.email !== target.email) {
    await forgetPendingFlows(db, target.id);
  }

  // Checked again in the same statement as the change
  if (role !== undefined || banned !== undefined) {
    await changeUserAccess(db, target.id, { role, banned });
  }

  // Name, or forget, the account on the provider the user signs in with
  if (account) {
    await claimProviderAccount(db, provider, { userId: target.id, ...account });
  } else if (accountChanged) {
    await deleteProviderAccount(db, provider.id, target.id);
  }

  // Someone a sign-up rule let in becomes an ordinary account, no longer checked against the rule
  if (adopted) {
    await deleteRuleMember(db, target.id);
  }

  // Whoever signed in with the account on the provider the user had, e.g. someone named by
  // mistake, is signed out, and their own token there revoked
  const accountReplaced = !!previousAccount && previousAccount.external_id !== account?.externalId;
  const roleChanged = !!changes.role && changes.role !== target.role;

  // A token keeps the permissions it was minted with, so revoke the user’s tokens rather than
  // wait up to an hour. The CMS then gets a new one for the new role. A role change only
  // concerns the installation tokens, as it doesn’t change what someone’s own token can do
  if (changes.banned || accountReplaced) {
    await cutOffUser(c, platform, target.id);
  } else if (roleChanged) {
    // Their tabs connect again with the new role
    await cutOffUser(c, platform, target.id, { sessions: false, tokens: 'installation' });
  }
};

/**
 * Register the user management endpoints, which only admins can use.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerUserRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/users', platform, { role: 'admin' });

  app.get('/v1/users', async (c) => {
    const { id: providerId } = c.get('gitProvider');
    const rows = await listUserRows(c.get('db'), providerId);
    const emailOn = await isEmailSignInOn(c.get('db'), c.get('gitProvider'));

    const pending = await countPendingRevocationsByUser(c.get('db'));

    return c.json({
      users: rows.map((row) => ({
        ...toPublicUser(/** @type {any} */ (row)),
        last_sign_in_at: row.lastSignInAt ? new Date(row.lastSignInAt).toISOString() : null,
        pending_token_revocations: pending.get(row.id) ?? 0,
        sign_in_methods: [
          ...(row.hasPassword ? ['password'] : []),
          ...(row.providerLogin ? [providerId] : []),
          // A link sent by email, while it’s on, to anyone with an address, once they no longer
          // have a temporary password to change
          ...(emailOn && toPublicUser(/** @type {any} */ (row)).email && !row.mustChangePassword
            ? [EMAIL_SIGN_IN_METHOD]
            : []),
        ],
        // The account on the provider, e.g. `github`, which may be one an admin named and the
        // person hasn’t signed in with yet
        [providerId]: row.providerLogin
          ? { login: row.providerLogin, waiting_for_sign_in: !row.providerSignedInAt }
          : null,
        sign_up_rule: row.ruleId ?? null,
      })),
    });
  });

  // Create a user with a temporary password, an account on the provider they sign in with, named
  // by the provider’s ID, e.g. `github`, or both. The admin’s browser generates the password, shows
  // it once, and sends only its prehash. While signing in with a link sent by email is on, a user
  // with an email address needs neither, and signs in with a link
  app.post('/v1/users', async (c) => {
    const body = await readJson(c);
    const provider = c.get('gitProvider');
    const username = validateUsername(body.username);
    const name = validateName(body.name);
    const email = validateEmail(body.email ?? null);

    if (
      body.prehash === undefined &&
      body[provider.id] === undefined &&
      !(email && (await isEmailSignInOn(c.get('db'), provider)))
    ) {
      throw new HttpError(
        400,
        'invalid_body',
        `A password, a ${provider.label} account, or an email address while signing in with a ` +
          'link sent by email is on, is required.',
      );
    }

    const role = validateRole(body.role);
    const prehash = body.prehash === undefined ? undefined : validatePrehash(body.prehash);
    const account =
      body[provider.id] === undefined
        ? undefined
        : await resolveProviderLogin(c, body[provider.id]);

    const auth = await getAuth(c, platform);

    const user = await createUser(auth, {
      username,
      name,
      email,
      role,
      prehash,
      mustChangePassword: !!prehash,
    });

    if (account) {
      await claimProviderAccountForNewUser(auth, c.get('db'), provider, {
        userId: user.id,
        ...account,
      });
    }

    await auditRequest(c, {
      action: 'user.create',
      target: user.id,
      meta: { role: user.role },
    });

    return c.json({ user: toPublicUser(user) }, 201);
  });

  app.patch('/v1/users/:id', async (c) => {
    const db = c.get('db');
    const target = await requireUser(db, c.req.param('id'));
    const body = await readJson(c);
    const internalAdapter = await getInternalAdapter(c, platform);
    const update = await validateUserUpdate(c, internalAdapter, target, body);
    const { changes, accountChanged, adopted } = update;

    await applyUserUpdate(c, platform, internalAdapter, target, update);

    await auditRequest(c, {
      action: 'user.update',
      target: target.id,
      meta: {
        fields: [
          ...Object.keys(changes),
          ...(accountChanged ? [c.get('gitProvider').id] : []),
          ...(adopted ? ['adopted'] : []),
        ],
        role: changes.role,
        disabled: changes.banned,
      },
    });

    return c.json({ user: toPublicUser(await requireUser(db, target.id)) });
  });

  app.delete('/v1/users/:id', async (c) => {
    const db = c.get('db');
    const target = await requireUser(db, c.req.param('id'));

    if (target.id === c.get('user').id) {
      throw new HttpError(409, 'cannot_delete_self', 'You can’t delete your own account.');
    }

    await assertNotLastAdmin(db, target);

    await revokeGitTokensForRequest(c, platform, await requireDataKeys(c), { userId: target.id });
    // Checked again in the same statement as the deletion, so two admins deleting each other at
    // once can’t leave none
    await deleteUser(db, target.id);
    await endUserAccess(c, platform, target.id, { sessions: false });
    await auditRequest(c, { action: 'user.delete', target: target.id });

    return c.json({ deleted: true });
  });

  // Reset a user’s password to a temporary one, which they must change at the next sign-in
  app.post('/v1/users/:id/password', async (c) => {
    const db = c.get('db');
    const target = await requireUser(db, c.req.param('id'));
    const { prehash } = await readJson(c);

    await setPassword(await getAuth(c, platform), target.id, validatePrehash(prehash), {
      mustChangePassword: true,
    });
    // Whatever the old password let someone start, e.g. linking their account on the provider, ends
    // too; the sessions are gone already
    await cutOffUser(c, platform, target.id, { sessions: false });

    await auditRequest(c, { action: 'user.password_reset', target: target.id });

    return c.json({ user: toPublicUser(await requireUser(db, target.id)) });
  });

  app.delete('/v1/users/:id/sessions', async (c) => {
    const db = c.get('db');
    const target = await requireUser(db, c.req.param('id'));

    await cutOffUser(c, platform, target.id);
    await auditRequest(c, { action: 'user.sign_out', target: target.id });

    return c.json({ signed_out: true });
  });
};
