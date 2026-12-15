/**
 * Exceptions — port of Python `exceptions.py`.
 *
 * Convention: wrong-type arguments → `TypeError`; state problems → `Error`.
 */

export class BaseCacheError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class CacheMissError extends BaseCacheError {}
