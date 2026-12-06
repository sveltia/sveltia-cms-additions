import { formatSender } from './http.js';

/**
 * Sending email through Resend’s API.
 * @import { HttpEmailProvider } from './http.js';
 * @see https://resend.com/docs/api-reference/emails/send-email
 * @see https://resend.com/docs/api-reference/errors
 */

/**
 * Resend’s error names that mean the API key doesn’t work for sending.
 */
const KEY_ERRORS = [
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
];

/**
 * Resend.
 * @type {HttpEmailProvider}
 */
export const resend = {
  label: 'Resend',
  /**
   * Create the request that sends an email.
   * @param {string} apiKey API key.
   * @param {import('../../types.js').OutgoingEmail} email Email.
   * @returns {Request} Request.
   */
  createRequest: (apiKey, { from, to, subject, text }) =>
    new Request('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: formatSender(from),
        to,
        subject,
        text,
      }),
    }),
  /**
   * Get what a failure means to the core.
   * @param {import('./http.js').ProviderFailure} failure Failure.
   * @returns {import('../email-error.js').EmailErrorCode} Code.
   */
  getErrorCode: ({ status, body: { name, message } }) => {
    const text = String(message ?? '');

    // An invalid key is a `validation_error`, among others, so the message tells
    if (KEY_ERRORS.includes(name) || /api key/i.test(text)) {
      return 'api_key_rejected';
    }

    if (status === 403) {
      // e.g. “The example.com domain is not verified.”
      if (/domain/i.test(text)) {
        return 'sender_not_verified';
      }

      // e.g. “You can only send testing emails to your own email address”
      if (/testing emails/i.test(text)) {
        return 'recipient_not_allowed';
      }
    }

    return 'send_failed';
  },
  messageField: 'message',
};
