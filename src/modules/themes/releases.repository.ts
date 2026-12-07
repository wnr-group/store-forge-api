import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { rowsOf, type DbTx } from '../../database/database.service.js';
import type {
  ThemeReleaseManifest,
  ThemeReleaseSource,
} from '../../database/schema/templates.js';

type Raw = Record<string, unknown>;

/** A release without its manifest: the manifest is large, so lists read only the page map out of it. */
export type ReleaseRow = {
  id: string;
  releaseNumber: number;
  source: ThemeReleaseSource;
  restoredFrom: string | null;
  restoredFromNumber: number | null;
  label: string | null;
  publishedBy: string | null;
  publishedAt: Date;
  templates: ThemeReleaseManifest['templates'];
};

export type ReleaseWithManifest = ReleaseRow & {
  manifest: ThemeReleaseManifest;
};

export type PendingRestore = {
  releaseId: string;
  releaseNumber: number;
  restoredAt: Date;
};

export type Publisher = {
  userId: string;
  name: string | null;
  email: string | null;
};

const toRow = (r: Raw): ReleaseRow => ({
  id: r.id as string,
  releaseNumber: Number(r.release_number),
  source: r.source as ThemeReleaseSource,
  restoredFrom: (r.restored_from as string | null) ?? null,
  restoredFromNumber:
    r.restored_from_number === null || r.restored_from_number === undefined
      ? null
      : Number(r.restored_from_number),
  label: (r.label as string | null) ?? null,
  publishedBy: (r.published_by as string | null) ?? null,
  publishedAt: new Date(r.published_at as string | Date),
  templates: (r.templates ?? {}) as ThemeReleaseManifest['templates'],
});

/**
 * Theme version history (migration 0090). Always called with a transaction opened by `DatabaseService.withUser`, so row level
 * security applies; every statement also filters by tenant and store, an independent second guard. Inserts are raw SQL because
 * the app role may only insert specific columns, and the number and publisher come from a trigger.
 */
@Injectable()
export class ReleasesRepository {
  async insertRelease(
    tx: DbTx,
    v: {
      tenantId: string;
      storeId: string;
      source: ThemeReleaseSource;
      restoredFrom: string | null;
      label: string | null;
      manifest: ThemeReleaseManifest;
    },
  ): Promise<{ id: string; releaseNumber: number; publishedAt: Date }> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        insert into public.theme_releases (tenant_id, store_id, source, restored_from, label, manifest)
        values (${v.tenantId}, ${v.storeId}, ${v.source}, ${v.restoredFrom}, ${v.label}, ${JSON.stringify(v.manifest)}::jsonb)
        returning id, release_number, published_at`),
    );
    const r = rows[0]!;
    return {
      id: r.id as string,
      releaseNumber: Number(r.release_number),
      publishedAt: new Date(r.published_at as string | Date),
    };
  }

  /** Newest first. Reads only the page map of each manifest (the product copies can be large). */
  async list(
    tx: DbTx,
    tenantId: string,
    storeId: string,
    limit: number,
  ): Promise<ReleaseRow[]> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select r.id, r.release_number, r.source, r.restored_from, o.release_number as restored_from_number, r.label,
               r.published_by, r.published_at, r.manifest -> 'templates' as templates
        from public.theme_releases r
        left join public.theme_releases o on o.store_id = r.store_id and o.id = r.restored_from
        where r.tenant_id = ${tenantId} and r.store_id = ${storeId}
        order by r.release_number desc
        limit ${limit}`),
    );
    return rows.map(toRow);
  }

  async get(
    tx: DbTx,
    tenantId: string,
    storeId: string,
    id: string,
  ): Promise<ReleaseWithManifest | null> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select r.id, r.release_number, r.source, r.restored_from, o.release_number as restored_from_number, r.label,
               r.published_by, r.published_at, r.manifest -> 'templates' as templates, r.manifest
        from public.theme_releases r
        left join public.theme_releases o on o.store_id = r.store_id and o.id = r.restored_from
        where r.id = ${id} and r.tenant_id = ${tenantId} and r.store_id = ${storeId}
        limit 1`),
    );
    const r = rows[0];
    if (!r) return null;
    return { ...toRow(r), manifest: r.manifest as ThemeReleaseManifest };
  }

  /** The newest release: the one that matches what shoppers see. */
  async latestNumber(
    tx: DbTx,
    tenantId: string,
    storeId: string,
  ): Promise<number | null> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select max(release_number) as n from public.theme_releases
        where tenant_id = ${tenantId} and store_id = ${storeId}`),
    );
    const n = rows[0]?.n;
    return n === null || n === undefined ? null : Number(n);
  }

  // ---- what the manifest records ---------------------------------------------------------------------------------

  /** The theme the store has applied (and its preset), as recorded in a release. */
  async appliedTheme(
    tx: DbTx,
    storeId: string,
  ): Promise<ThemeReleaseManifest['theme']> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select theme_id, theme_version, selected_preset_id, selected_preset_version
        from public.store_themes where store_id = ${storeId} limit 1`),
    );
    const r = rows[0];
    if (!r) return null;
    return {
      themeId: r.theme_id as string,
      themeVersion: Number(r.theme_version),
      presetId: (r.selected_preset_id as string | null) ?? null,
      presetVersion:
        r.selected_preset_version === null ||
        r.selected_preset_version === undefined
          ? null
          : Number(r.selected_preset_version),
    };
  }

  /** The published design settings of every customized product. */
  async publishedPresentations(
    tx: DbTx,
    tenantId: string,
    storeId: string,
  ): Promise<Record<string, Record<string, unknown>>> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select product_id, published from public.product_presentations
        where tenant_id = ${tenantId} and store_id = ${storeId} and published is not null`),
    );
    const out: Record<string, Record<string, unknown>> = {};
    for (const r of rows)
      out[r.product_id as string] = r.published as Record<string, unknown>;
    return out;
  }

  // ---- restore bookkeeping ---------------------------------------------------------------------------------------

  async pending(
    tx: DbTx,
    tenantId: string,
    storeId: string,
  ): Promise<PendingRestore | null> {
    const rows = rowsOf<Raw>(
      await tx.execute(sql`
        select p.release_id, r.release_number, p.restored_at
        from public.theme_pending_restores p
        join public.theme_releases r on r.store_id = p.store_id and r.id = p.release_id
        where p.tenant_id = ${tenantId} and p.store_id = ${storeId}
        limit 1`),
    );
    const r = rows[0];
    if (!r) return null;
    return {
      releaseId: r.release_id as string,
      releaseNumber: Number(r.release_number),
      restoredAt: new Date(r.restored_at as string | Date),
    };
  }

  async setPending(
    tx: DbTx,
    tenantId: string,
    storeId: string,
    releaseId: string,
  ): Promise<void> {
    await tx.execute(sql`
      insert into public.theme_pending_restores (tenant_id, store_id, release_id)
      values (${tenantId}, ${storeId}, ${releaseId})
      on conflict (store_id) do update set release_id = excluded.release_id`);
  }

  async clearPending(
    tx: DbTx,
    tenantId: string,
    storeId: string,
  ): Promise<void> {
    await tx.execute(sql`
      delete from public.theme_pending_restores
      where tenant_id = ${tenantId} and store_id = ${storeId}`);
  }

  async insertBackup(
    tx: DbTx,
    v: {
      tenantId: string;
      storeId: string;
      templateId: string;
      document: Record<string, unknown>;
      revision: number;
      releaseId: string;
    },
  ): Promise<void> {
    await tx.execute(sql`
      insert into public.theme_draft_backups (tenant_id, store_id, template_id, document, revision, reason, release_id)
      values (${v.tenantId}, ${v.storeId}, ${v.templateId}, ${JSON.stringify(v.document)}::jsonb, ${v.revision}, 'restore', ${v.releaseId})`);
  }

  // ---- who published ---------------------------------------------------------------------------------------------

  async publishers(
    tx: DbTx,
    tenantId: string,
    userIds: string[],
  ): Promise<Map<string, Publisher>> {
    const out = new Map<string, Publisher>();
    if (userIds.length === 0) return out;
    const rows = rowsOf<Raw>(
      await tx.execute(
        sql`select * from public.theme_release_publishers(${tenantId}::uuid, ARRAY[${sql.join(
          userIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]::uuid[])`,
      ),
    );
    for (const r of rows)
      out.set(r.user_id as string, {
        userId: r.user_id as string,
        name: (r.full_name as string | null) ?? null,
        email: (r.email as string | null) ?? null,
      });
    return out;
  }
}
