/**
 * Repository permissions that only let the CMS find deploy previews: Cloudflare Pages reports them
 * as check runs, and Vercel and GitHub Pages as deployments. Apps created before they were asked
 * for don’t have them until their owner adds them and the installation accepts them, so a token is
 * minted without them meanwhile.
 * @type {Record<string, string>}
 */
export const PREVIEW_PERMISSIONS = { checks: 'read', deployments: 'read' };

/**
 * How long to mint tokens without {@link PREVIEW_PERMISSIONS} after GitHub refused them, before
 * asking again in case the installation has accepted them since. The status check on the
 * Administration page asks sooner, as an admin selects Check Again once they’ve been accepted.
 */
const RETRY_INTERVAL = 10 * 60 * 1000;

/**
 * When GitHub last refused {@link PREVIEW_PERMISSIONS}, by installation ID, so an installation that
 * lacks them doesn’t cost a refused request for every token.
 * @type {Map<number, number>}
 */
const refusedAt = new Map();

/**
 * Remove {@link PREVIEW_PERMISSIONS} from a set of permissions.
 * @param {Record<string, string>} permissions Permissions.
 * @returns {Record<string, string>} Permissions without them.
 */
export const withoutPreviewPermissions = (permissions) =>
  Object.fromEntries(
    Object.entries(permissions).filter(([name]) => !(name in PREVIEW_PERMISSIONS)),
  );

/**
 * Check whether tokens for an installation are minted without {@link PREVIEW_PERMISSIONS}, as
 * GitHub refused them a moment ago.
 * @param {number} installationId Installation ID.
 * @returns {boolean} Result.
 */
export const isSkippingPreviewPermissions = (installationId) => {
  const at = refusedAt.get(installationId);

  return at !== undefined && Date.now() - at < RETRY_INTERVAL;
};

/**
 * Record whether GitHub refuses {@link PREVIEW_PERMISSIONS} for an installation.
 * @param {number} installationId Installation ID.
 * @param {boolean} refused Whether it refuses them.
 */
export const setPreviewPermissionsRefused = (installationId, refused) => {
  if (refused) {
    refusedAt.set(installationId, Date.now());
  } else {
    refusedAt.delete(installationId);
  }
};
