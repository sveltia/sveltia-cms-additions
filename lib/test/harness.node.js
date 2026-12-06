import { DatabaseSync } from 'node:sqlite';

import { EmailError } from '../core/email.js';

import { ADMIN_SECRET, createSite, env, wrapDatabase } from './memory-site.js';

/**
 * What the tests run against on Node: the core on the in-memory platform, whose live updates are
 * recorded. It stands in for `harness.js` in the Node project of the tests.
 * @import { Database, SqlRunner } from '../types.js';
 */

export { ADMIN_SECRET };

/**
 * Functions collecting the messages sent to every tab, for {@link listen}.
 * @type {Set<(message: Record<string, any>) => void>}
 */
const listeners = new Set();

/**
 * The site the tests’ requests go to, on a platform with live updates that are recorded rather
 * than sent.
 */
const site = createSite({
  realtime: true,
  email: true,
  /**
   * Hand a message sent to every tab to the listeners.
   * @param {Record<string, any>} message Message.
   */
  onBroadcast: (message) => {
    listeners.forEach((listener) => listener(message));
  },
});

/**
 * The platform the tests’ requests go to.
 */
export const { memory } = site;

/**
 * Database of the tenant, which the requests of the tests go to.
 */
export const { db } = site;

/**
 * Get an empty database of its own for a test file.
 * @param {string} _name Name, unique to the test file.
 * @returns {Database & SqlRunner} Database.
 */
export const getTestDatabase = (_name) => wrapDatabase(new DatabaseSync(':memory:'));

/**
 * Send a request to the app.
 */
export const { request } = site;

/**
 * Run the background jobs, as the platform’s scheduler would.
 * @returns {Promise<number | null>} When the next job is due, if any.
 */
export const runJobs = () => memory.runJobs(env);

/**
 * Get a ticket like a tab opening its connection, and collect the messages sent to every tab.
 * @param {string} token Session token.
 * @param {string} origin Origin of the CMS, which must be allowed.
 * @returns {Promise<any[]>} Messages received, filled in as they come.
 */
export const listen = async (token, origin) => {
  const response = await request('/v1/socket/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: origin },
  });

  if (!response.ok) {
    throw new Error(`No ticket: ${response.status}`);
  }

  /** @type {any[]} */
  const messages = [];

  listeners.add((message) => messages.push(message));

  return messages;
};

/**
 * Get the emails sent so far, once the tasks run in the background have finished.
 * @returns {Promise<import('../types.js').OutgoingEmail[]>} Emails.
 */
export const getSentEmails = async () => {
  await memory.settle();

  return [...memory.emails];
};

/**
 * Forget the rate limit counters whose keys start with a prefix, as if their windows had ended.
 * @param {string} prefix Key prefix.
 * @returns {Promise<void>}
 */
export const forgetRateLimits = async (prefix) => {
  memory.forgetRateLimits(prefix);
};

/**
 * Make sending email fail, or work again.
 * @param {import('../core/email-error.js').EmailErrorCode | null} code Why it fails, or `null`.
 */
export const failEmail = (code) => {
  memory.failEmail(code ? new EmailError(code, `Failed: ${code}`) : null);
};

/**
 * Reset what the platform keeps outside the tenant’s tables between tests: the rate limits, the
 * wake-ups, the messages and their listeners, and the emails sent.
 * @returns {Promise<void>}
 */
export const resetPlatform = async () => {
  await memory.settle();
  listeners.clear();
  memory.reset();
};
