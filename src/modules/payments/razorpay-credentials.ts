import { sql } from 'drizzle-orm';
import { rowsOf, type DbTx } from '../../database/database.service.js';
import { decryptSecret } from './credentials-crypto.js';
import type { KeyEnv } from './credentials-key.js';

/**
 * The reviewed reader of a tenant's Razorpay credentials. It is the only caller of `decryptSecret`.
 *
 * It must run inside a transaction of the tenant-pinned checkout role: the SECURITY DEFINER function it calls refuses any
 * tenant other than the pinned one, and `authenticated` (so PostgREST) cannot execute it at all. The plaintext secrets live
 * only in the returned object, which callers keep in a local variable for the duration of one operation and never log,
 * store or return.
 */
export interface RazorpayAccount {
  keyId: string;
  keySecret: string;
  /** null when the Owner has not saved one. */
  webhookSecret: string | null;
  enabled: boolean;
  verified: boolean;
}

interface Row {
  key_id: string;
  secret_ciphertext: string;
  iv: string;
  auth_tag: string;
  key_version: number;
  webhook_secret_ciphertext: string | null;
  webhook_secret_iv: string | null;
  webhook_secret_auth_tag: string | null;
  webhook_secret_key_version: number | null;
  enabled: boolean;
  verification_status: string;
}

/** Turns a stored row into usable credentials. Throws if decryption fails (wrong key, tampered data). */
function decode(row: Row, tenantId: string, env: KeyEnv): RazorpayAccount {
  const keySecret = decryptSecret(
    {
      ciphertext: row.secret_ciphertext,
      iv: row.iv,
      authTag: row.auth_tag,
      keyVersion: row.key_version,
    },
    tenantId,
    env,
  );
  const webhookSecret =
    row.webhook_secret_ciphertext &&
    row.webhook_secret_iv &&
    row.webhook_secret_auth_tag &&
    row.webhook_secret_key_version
      ? decryptSecret(
          {
            ciphertext: row.webhook_secret_ciphertext,
            iv: row.webhook_secret_iv,
            authTag: row.webhook_secret_auth_tag,
            keyVersion: row.webhook_secret_key_version,
          },
          tenantId,
          env,
        )
      : null;
  return {
    keyId: row.key_id,
    keySecret,
    webhookSecret,
    enabled: row.enabled,
    verified: row.verification_status === 'verified',
  };
}

/**
 * The Razorpay credentials of the store the transaction is pinned to; `null` when that store has none. Each store has its own Razorpay
 * account, and a transaction that pinned no store gets none (the database function fails closed). Throws if decryption fails.
 */
export async function loadRazorpayAccount(
  tx: DbTx,
  tenantId: string,
  env: KeyEnv = process.env,
): Promise<RazorpayAccount | null> {
  const row = rowsOf<Row>(
    await tx.execute(
      sql`select * from public.get_razorpay_credentials(${tenantId}::uuid)`,
    ),
  )[0];
  return row ? decode(row, tenantId, env) : null;
}

/**
 * The credentials of EVERY store of the pinned tenant, for a payment webhook: it learns which store an event belongs to by checking
 * the signature against each store's own webhook secret (only the right store's verifies), never from the unverified body.
 */
export async function loadAllRazorpayAccounts(
  tx: DbTx,
  tenantId: string,
  env: KeyEnv = process.env,
): Promise<{ storeId: string; account: RazorpayAccount }[]> {
  return rowsOf<Row & { store_id: string }>(
    await tx.execute(
      sql`select * from public.get_razorpay_credentials_all(${tenantId}::uuid)`,
    ),
  ).map((row) => ({
    storeId: row.store_id,
    account: decode(row, tenantId, env),
  }));
}
