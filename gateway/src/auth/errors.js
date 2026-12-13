/**
 * An authentication failure that maps to an HTTP status and, for 401, a `WWW-Authenticate` error code.
 * `code` is a fixed string (never token content) so it is safe to log.
 */
export class AuthError extends Error {
  /**
   * @param {'invalid_token' | 'unauthenticated' | 'forbidden' | 'unavailable'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = code === 'forbidden' ? 403 : code === 'unavailable' ? 503 : 401;
  }
}
