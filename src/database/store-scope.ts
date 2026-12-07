import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which tenant and store the current request works in, carried to the database transaction without every service passing it along.
 *
 * `tenantId` comes from the verified membership; `storeId` is only the caller's CHOICE (X-Store-Id). Neither grants anything: the
 * database function `current_store_id()` checks the choice against the signed-in user's access to that store, and row level security
 * then shows and accepts only that store's rows. Without a choice the tenant's oldest non-archived store is used (temporary, see
 * docs/MULTI_STORE.md).
 */
export interface StoreScope {
  tenantId: string;
  storeId?: string;
}

const storage = new AsyncLocalStorage<StoreScope>();

export const runWithStoreScope = <T>(scope: StoreScope, fn: () => T): T =>
  storage.run(scope, fn);

export const currentStoreScope = (): StoreScope | undefined =>
  storage.getStore();
