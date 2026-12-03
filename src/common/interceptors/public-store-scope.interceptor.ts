import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { from, Observable, switchMap } from 'rxjs';
import { DatabaseService, rowsOf } from '../../database/database.service.js';
import { runWithStoreScope } from '../../database/store-scope.js';

/** The checkout role is pinned to a tenant; the lookup itself needs a tenant to be pinned to, and finds none. */
const NO_TENANT = '00000000-0000-0000-0000-000000000000';
const TTL_MS = 30_000;
const MAX_ENTRIES = 500;

interface Resolved {
  tenantId: string;
  storeId: string;
}

/**
 * A shopper's request to `/public/stores/:slug/...` is about ONE store, named by the address. This resolves the slug to the store (active
 * stores of active organizations only) and runs the handler inside that store's scope, so every checkout-role transaction the request
 * opens, however deep in the code, is pinned to it: it can read and write that store's products, customers, orders and payments and no
 * other store's. Unknown stores get no scope here and are answered "not found" by the handler, as before.
 *
 * The slug comes from the URL, never trusted for access: the database only pins a store that belongs to the tenant it resolved with.
 */
@Injectable()
export class PublicStoreScopeInterceptor implements NestInterceptor {
  private readonly cache = new Map<
    string,
    { value: Resolved | null; expires: number }
  >();

  constructor(private readonly db: DatabaseService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<{
      route?: { path?: string };
      params?: { slug?: string };
    }>();
    const slug = request.params?.slug;
    if (!slug || !request.route?.path?.includes('/public/stores/:slug'))
      return next.handle();
    return from(this.resolve(slug.toLowerCase())).pipe(
      switchMap((store) =>
        store
          ? new Observable<unknown>((subscriber) =>
              runWithStoreScope(store, () =>
                next.handle().subscribe(subscriber),
              ),
            )
          : next.handle(),
      ),
    );
  }

  private async resolve(slug: string): Promise<Resolved | null> {
    const hit = this.cache.get(slug);
    if (hit && hit.expires > Date.now()) return hit.value;
    const row = await this.db.withCheckout(
      NO_TENANT,
      async (tx) =>
        rowsOf<{ tenant_id: string; store_id: string }>(
          await tx.execute(
            sql`select tenant_id, store_id from public.get_checkout_store(${slug})`,
          ),
        )[0],
    );
    const value = row
      ? { tenantId: row.tenant_id, storeId: row.store_id }
      : null;
    if (this.cache.size >= MAX_ENTRIES)
      this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(slug, { value, expires: Date.now() + TTL_MS });
    return value;
  }
}
