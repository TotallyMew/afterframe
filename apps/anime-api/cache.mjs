import { ScraperError } from './errors.mjs';

// Bounded memory and single-flight loads; failures never become successful cache entries.
export class Cache {
  entries = new Map();
  pending = new Map();
  constructor(limit = 500) {
    this.limit = limit;
  }
  async get(key, ttl, load, refresh = false) {
    const saved = this.entries.get(key);
    if (!refresh && saved?.expires > Date.now()) return saved.value;
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.pending.size >= 24) throw new ScraperError('BUSY', 'Scraper is busy. Retry shortly.', 503);
    const task = Promise.resolve()
      .then(load)
      .then((value) => {
        this.entries.delete(key);
        if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value);
        this.entries.set(key, { value, expires: Date.now() + ttl });
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}
