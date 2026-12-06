export class ScraperError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function requireValue(condition, message) {
  if (!condition) throw new ScraperError('INVALID_INPUT', message, 400);
}
