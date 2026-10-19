export class BrowserError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    this.details = details;
  }
}
export function fail(code, message, details) { throw new BrowserError(code, message, details); }
export function errorObject(error) {
  return { code: error.code || 'INTERNAL_ERROR', message: error.message || String(error), ...(error.details === undefined ? {} : { details: error.details }) };
}
