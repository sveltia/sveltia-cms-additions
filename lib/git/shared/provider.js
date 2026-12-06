import { deleteSettings } from '../../core/store/settings.js';

/**
 * What the adapters of a connection an admin entered, e.g. GitLab’s or Gitea’s, share: reading the
 * connection for the rest of the service, and forgetting it.
 * @import { Database, DataKeys } from '../../types.js';
 * @import { ProviderConnection } from '../../core/git-provider.js';
 */

/**
 * Create the adapter’s methods that read or forget the connection.
 * @template {{ clientId: string | null }} Info
 * @template Config
 * @param {object} args Arguments.
 * @param {string} args.id Provider ID, which the setup status is keyed with.
 * @param {(db: Database) => Promise<Info | undefined>} args.getConnectionInfo Function that gets
 * the connection, without its secrets.
 * @param {(db: Database, keys: DataKeys) => Promise<Config | null>} args.getConnectionConfig
 * Function that gets the connection with its secrets.
 * @param {(info: Info) => Record<string, any>} args.summarizeConnection Function that gets what
 * admins see of the connection.
 * @param {(info: Info) => string} args.getRepositoryOf Function that gets the repository of the
 * connection, e.g. `owner/name`.
 * @param {(config: Config, db: Database, keys: DataKeys) => ProviderConnection |
 * Promise<ProviderConnection>} args.createConnection Function that creates the connection.
 * @param {Record<string, string>} args.settingKeys Keys of the connection’s settings.
 * @returns {{
 * getRepository: (db: Database) => Promise<string | null>,
 * canSignIn: (db: Database) => Promise<boolean>,
 * getSetupStatus: (db: Database) => Promise<Record<string, any>>,
 * connect: (db: Database, keys: DataKeys) => Promise<ProviderConnection | null>,
 * forgetConnection: (db: Database) => Promise<void>,
 * }} Methods.
 */
export const createConnectionMethods = ({
  id,
  getConnectionInfo,
  getConnectionConfig,
  summarizeConnection,
  getRepositoryOf,
  createConnection,
  settingKeys,
}) => ({
  /**
   * Get the repository.
   * @param {Database} db Database.
   * @returns {Promise<string | null>} Repository, e.g. `owner/name`.
   */
  getRepository: async (db) => {
    const info = await getConnectionInfo(db);

    return (info && getRepositoryOf(info)) ?? null;
  },
  /**
   * Check whether people can sign in with the provider, which takes an OAuth application.
   * @param {Database} db Database.
   * @returns {Promise<boolean>} Result.
   */
  canSignIn: async (db) => !!(await getConnectionInfo(db))?.clientId,
  /**
   * Get the connection, for the setup wizard.
   * @param {Database} db Database.
   * @returns {Promise<Record<string, any>>} Status.
   */
  getSetupStatus: async (db) => {
    const info = await getConnectionInfo(db);

    return { [id]: info ? summarizeConnection(info) : null };
  },
  /**
   * Get the connection, if it’s set up and its secrets can be decrypted.
   * @param {Database} db Database.
   * @param {DataKeys} keys Keys derived from the data key.
   * @returns {Promise<ProviderConnection | null>} Connection.
   */
  connect: async (db, keys) => {
    const config = await getConnectionConfig(db, keys);

    return config ? createConnection(config, db, keys) : null;
  },
  /**
   * Forget the connection, whose secrets can’t be used once they can’t be decrypted.
   * @param {Database} db Database.
   * @returns {Promise<void>}
   */
  forgetConnection: (db) => deleteSettings(db, Object.values(settingKeys)),
});
