import { getSecretSetting } from '../../core/settings.js';

import { GitHubError } from './api.js';
import { getApp, getInstallation, toInstallationArgs, withInstallationToken } from './app.js';
import { PREVIEW_PERMISSIONS, setPreviewPermissionsRefused } from './permissions.js';
import { getDefaultBranchProtection } from './repository.js';
import {
  getAppSettingsUrl,
  getGitHubAppInfo,
  getGitHubInstallation,
  GITHUB_SETTINGS,
  updateInstallationName,
} from './settings.js';

/**
 * @import { Database, DataKeys } from '../../types.js';
 * @import { BranchProtection } from './repository.js';
 */

/**
 * State of the connection to GitHub:
 * - `not_registered`: no app has been registered;
 * - `key_missing`: the private key was lost when the data key was replaced;
 * - `key_rejected`: GitHub doesn’t accept the private key, e.g. because it was deleted there;
 * - `not_installed`: the app isn’t installed on the repository (any more);
 * - `suspended`: the installation is suspended;
 * - `unreachable`: GitHub couldn’t be reached or failed;
 * - `ok`: everything works.
 * @typedef {'not_registered' | 'key_missing' | 'key_rejected' | 'not_installed' | 'suspended' |
 * 'unreachable' | 'ok'} GitHubConnectionStatus
 */

/**
 * GitHub settings and their state, as the API returns them.
 * @typedef {object} GitHubStatus
 * @property {GitHubConnectionStatus} status Connection state.
 * @property {{ id: number, slug: string, owner: string, html_url: string, settings_url: string }
 * | null} app Registered app.
 * @property {{ owner: string, name: string } | null} installation Repository the app is installed
 * on.
 * @property {{ name: string, protection: BranchProtection } | null} default_branch Default branch
 * and its protection, when it could be checked.
 * @property {string[]} missing_permissions Permissions the app asks for today that the installation
 * hasn’t accepted, e.g. `checks` on an app created before deploy previews needed it. The app’s owner
 * adds them in the app’s settings, then the installation’s owner accepts them.
 * @property {string | null} installation_url Installation’s settings page on GitHub, where new
 * permissions are accepted.
 */

/**
 * Check the GitHub App with GitHub: whether its private key works, whether it’s still installed on
 * the repository, and whether rulesets protect the default branch.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @returns {Promise<GitHubStatus>} Status.
 */
export const getGitHubStatus = async (db, keys) => {
  const [info, storedInstallation, privateKey] = await Promise.all([
    getGitHubAppInfo(db),
    getGitHubInstallation(db),
    getSecretSetting(db, keys, GITHUB_SETTINGS.privateKey),
  ]);

  if (!info) {
    return {
      status: 'not_registered',
      app: null,
      installation: null,
      default_branch: null,
      missing_permissions: [],
      installation_url: null,
    };
  }

  // Updated below if the repository has been renamed
  let installation = storedInstallation;

  let missingPermissions = /** @type {string[]} */ ([]);
  let installationUrl = /** @type {string | null} */ (null);

  /**
   * Build the result.
   * @param {GitHubConnectionStatus} status Status.
   * @param {GitHubStatus['default_branch']} [defaultBranch] Default branch.
   * @returns {GitHubStatus} Result.
   */
  const result = (status, defaultBranch = null) => ({
    status,
    app: {
      id: info.id,
      slug: info.slug,
      owner: info.owner,
      html_url: info.htmlUrl,
      settings_url: getAppSettingsUrl(info),
    },
    installation: installation ? { owner: installation.owner, name: installation.name } : null,
    default_branch: defaultBranch,
    // Adding permissions doesn’t help a connection that doesn’t work in the first place
    missing_permissions: status === 'ok' ? missingPermissions : [],
    installation_url: installationUrl,
  });

  if (!privateKey) {
    return result('key_missing');
  }

  const credentials = { appId: info.id, privateKey };

  /**
   * Map an error to a status. Anything but an error response, e.g. a network error, means GitHub
   * couldn’t be reached.
   * @param {unknown} error Error.
   * @param {Record<number, GitHubConnectionStatus>} statuses Status by GitHub’s response status.
   * @returns {GitHubStatus} Result.
   */
  const fail = (error, statuses) =>
    result(
      (error instanceof GitHubError ? statuses[error.providerStatus] : undefined) ?? 'unreachable',
    );

  try {
    await getApp(credentials);
  } catch (error) {
    return fail(error, { 401: 'key_rejected' });
  }

  if (!installation) {
    return result('not_installed');
  }

  try {
    const details = await getInstallation(credentials, installation.id);

    if (details.suspended_at) {
      return result('suspended');
    }

    installationUrl = details.html_url ?? null;
    missingPermissions = Object.keys(PREVIEW_PERMISSIONS).filter(
      (name) => !details.permissions?.[name],
    );
    // Tokens get them again straight away once they’ve been accepted
    setPreviewPermissionsRefused(installation.id, missingPermissions.length > 0);

    return await withInstallationToken(
      credentials,
      toInstallationArgs(installation, { metadata: 'read' }),
      async ({ token, repositories }) => {
        installation = await updateInstallationName(db, installation, repositories);

        try {
          return result('ok', await getDefaultBranchProtection(token, installation));
        } catch {
          // The app works; only the check failed
          return result('ok');
        }
      },
    );
  } catch (error) {
    // 404: the app was uninstalled; 422: the repository was removed from the installation
    return fail(error, { 404: 'not_installed', 422: 'not_installed' });
  }
};
