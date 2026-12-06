/**
 * Control characters, line breaks included.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_REGEX = /[\x00-\x1f\x7f]/;

/**
 * Check whether a value has a line break or another control character, which would break a header
 * or a single-line field, e.g. an API key or an email sender’s name.
 * @param {string} value Value.
 * @returns {boolean} Result.
 */
export const hasControlCharacters = (value) => CONTROL_CHARACTER_REGEX.test(value);

/**
 * Longest entry key, e.g. of a lock, presence or comment: a collection name, an entry slug or file
 * name, and for a lock a branch.
 */
export const MAX_KEY_LENGTH = 512;

/**
 * Check whether a value is a valid entry key: a non-empty string of up to {@link MAX_KEY_LENGTH}
 * characters.
 * @param {unknown} value Value.
 * @returns {value is string} Result.
 */
export const isEntryKey = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH;

/**
 * Longest email address, as SMTP allows.
 */
export const MAX_EMAIL_LENGTH = 254;
