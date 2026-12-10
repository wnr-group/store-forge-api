/**
 * Master key for the tenants' payment credentials (Razorpay secrets), read from the environment on demand.
 *
 * Deliberately NOT part of `config/env.validation.ts`: that class fails the whole application at startup, but only the
 * payment-settings save needs this key. A missing or invalid key must leave the storefront, the dashboard, the status
 * read and the removal of a configuration working, and make only the save fail closed (see payments.service).
 *
 * A single variable: `CREDENTIALS_ENCRYPTION_KEY` holds 32 random bytes, standard base64 (generate with
 * `openssl rand -base64 32`). Every row is stored with `key_version` 1, which stays in the schema so a rotation scheme
 * can be reintroduced without a migration, but nothing reads it to choose a key.
 */

/** Why a key could not be used. Only this category is ever logged or returned, never any value. */
export type CredentialsKeyFailure = 'key_missing' | 'key_invalid';

export class CredentialsKeyError extends Error {
  readonly category: CredentialsKeyFailure;

  constructor(category: CredentialsKeyFailure) {
    super(category);
    this.name = 'CredentialsKeyError';
    this.category = category;
  }
}

export type KeyEnv = Readonly<Record<string, string | undefined>>;

export interface LoadedKey {
  key: Buffer;
  version: number;
}

const KEY_BYTES = 32;
/** The value written to every `key_version` column (smallint, NOT NULL, CHECK >= 1). */
export const KEY_VERSION = 1;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** The master key. Strict on purpose: anything not exactly 32 canonical base64 bytes is refused. Validated every time it is asked for, never at startup. */
export function loadKey(env: KeyEnv = process.env): LoadedKey {
  const raw = env.CREDENTIALS_ENCRYPTION_KEY;
  if (raw === undefined || raw === '')
    throw new CredentialsKeyError('key_missing');
  if (raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw))
    throw new CredentialsKeyError('key_invalid');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== raw)
    throw new CredentialsKeyError('key_invalid');
  return { key, version: KEY_VERSION };
}
