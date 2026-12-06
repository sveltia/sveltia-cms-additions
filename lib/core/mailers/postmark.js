import { formatSender } from './http.js';

/**
 * Sending email through Postmark’s API.
 * @import { EmailErrorCode } from '../email-error.js';
 * @import { HttpEmailProvider } from './http.js';
 * @see https://postmarkapp.com/developer/api/email-api
 * @see https://postmarkapp.com/developer/api/overview#error-codes
 */

/**
 * Postmark’s API error codes, and what they mean to the core: a bad server token, an inactive
 * recipient, e.g. after a hard bounce, and an account pending approval, which only sends to the
 * sender’s domain. Any other is `send_failed`, unless it’s about the sender signature.
 * @type {Record<number, EmailErrorCode>}
 */
const ERROR_CODES = {
  10: 'api_key_rejected',
  406: 'recipient_suppressed',
  412: 'recipient_not_allowed',
};

/**
 * Postmark.
 * @type {HttpEmailProvider}
 */
export const postmark = {
  label: 'Postmark',
  /**
   * Create the request that sends an email.
   * @param {string} apiKey API key.
   * @param {import('../../types.js').OutgoingEmail} email Email.
   * @returns {Request} Request.
   */
  createRequest: (apiKey, { from, to, subject, text }) =>
    new Request('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': apiKey,
      },
      body: JSON.stringify({
        From: formatSender(from),
        To: to,
        Subject: subject,
        TextBody: text,
        MessageStream: 'outbound',
      }),
    }),
  /**
   * Get what a failure means to the core.
   * @param {import('./http.js').ProviderFailure} failure Failure.
   * @returns {import('../email-error.js').EmailErrorCode} Code.
   */
  getErrorCode: ({ body: { ErrorCode: code, Message: message } }) => {
    if (typeof code === 'number' && ERROR_CODES[code]) {
      return ERROR_CODES[code];
    }

    // No code of its own: e.g. “The 'From' address you supplied … is not a Sender Signature”
    if (/sender signature/i.test(String(message ?? ''))) {
      return 'sender_not_verified';
    }

    return 'send_failed';
  },
  messageField: 'Message',
};
