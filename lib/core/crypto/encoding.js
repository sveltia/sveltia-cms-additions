/**
 * Encode bytes as base64url without padding.
 * @param {ArrayBuffer | Uint8Array} bytes Bytes.
 * @returns {string} Encoded string.
 */
export const toBase64Url = (bytes) =>
  (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toBase64({
    alphabet: 'base64url',
    omitPadding: true,
  });

/**
 * Decode a base64url string, with or without padding.
 * @param {string} str Encoded string.
 * @returns {Uint8Array} Bytes.
 * @throws {SyntaxError} If the string isn’t valid base64url.
 */
export const fromBase64Url = (str) => Uint8Array.fromBase64(str, { alphabet: 'base64url' });

/**
 * Encode a string as UTF-8 bytes.
 * @param {string} str String.
 * @returns {Uint8Array} Bytes.
 */
export const toUtf8 = (str) => new TextEncoder().encode(str);

/**
 * Generate cryptographically random bytes.
 * @param {number} length Number of bytes.
 * @returns {Uint8Array} Bytes.
 */
export const getRandomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

/**
 * Generate a random token, as base64url.
 * @param {number} length Number of random bytes.
 * @returns {string} Token.
 */
export const getRandomToken = (length) => toBase64Url(getRandomBytes(length));

/**
 * Hash a string with SHA-256, as base64url.
 * @param {string} value Value.
 * @returns {Promise<string>} Hash.
 */
export const sha256Base64Url = async (value) =>
  toBase64Url(await crypto.subtle.digest('SHA-256', toUtf8(value)));

/**
 * Length of 256 bits as base64url without padding, e.g. a SHA-256 hash or a 32-byte random token.
 */
export const BASE64URL_256_BIT_LENGTH = 43;

/**
 * 256 bits as base64url without padding.
 */
export const BASE64URL_256_BIT_REGEX = new RegExp(`^[\\w-]{${BASE64URL_256_BIT_LENGTH}}$`);
