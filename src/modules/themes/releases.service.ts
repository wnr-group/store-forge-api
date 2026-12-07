import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { conflict, invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import { DatabaseService, type DbTx } from '../../database/database.service.js';
import type { ThemeReleaseManifest } from '../../database/schema/templates.js';
import { StorageService } from '../storage/storage.service.js';
import type {
  PendingRestoreDto,
  ReleaseDetailDto,
  ReleasePreviewDto,
  ReleaseSummaryDto,
  RestoreReleaseDto,
  RestoreReleaseResultDto,
  RestoredPageDto,
} from './releases.dto.js';
import {
  ReleasesRepository,
  type ReleaseRow,
  type ReleaseWithManifest,
} from './releases.repository.js';
import { ThemesRepository } from './themes.repository.js';
import { issuesToFieldErrors, requireStore } from './themes.shared.js';
import { validateTemplateDocument } from './validation/template-document.js';

type StoreRef = { id: string };

const releaseNotFound = () =>
  notFound('That version could not be found.', 'RELEASE_NOT_FOUND');

/** A copy of the product design settings can make a manifest large; past this size they are left out so a publish never fails because of it. */
const MAX_MANIFEST_BYTES = 12 * 1024 * 1024;

/** How many versions the history lists. Publishing is occasional, so this is years of history. */
const HISTORY_LIMIT = 200;

/** Every stored image path (`<folder>/<file>`, not a link or a theme picture) a document refers to, at any depth. */
export function imagePathsIn(doc: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(doc)) {
    for (const item of doc) imagePathsIn(item, out);
  } else if (doc !== null && typeof doc === 'object') {
    const record = doc as Record<string, unknown>;
    const path = record.path;
    if (
      typeof path === 'string' &&
      path.includes('/') &&
      !path.startsWith('/') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(path)
    )
      out.add(path);
    for (const value of Object.values(record)) imagePathsIn(value, out);
  }
  return [...out];
}

/**
 * Theme version history. A release is an immutable snapshot of the whole live theme taken at every publish. This service records
 * them (inside the publish transaction, so a publish and its snapshot are one unit), lists and previews them, and restores one
 * into the DRAFT: a restore never goes live by itself and never touches the live store.
 */
@Injectable()
export class ReleasesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: ReleasesRepository,
    private readonly templates: ThemesRepository,
    private readonly storage: StorageService,
  ) {}

  // ---- recording (called by the publish flows, inside their transaction) ------------------------------------------

  /**
   * Snapshots what is live now. `completesRestore` is true only for a whole-theme publish: it turns a pending restore into the
   * release's "restored from" link and clears it. A single-page publish records a plain release and leaves the restore pending.
   */
  async record(
    tx: DbTx,
    ctx: OrgContext,
    store: StoreRef,
    opts: { label?: string | null; completesRestore: boolean },
  ): Promise<{ id: string; releaseNumber: number }> {
    const rows = await this.templates.listTemplates(tx, ctx.tenantId, store.id);
    const manifestTemplates: ThemeReleaseManifest['templates'] = {};
    for (const t of rows) {
      if (
        t.status !== 'active' ||
        !t.publishedVersionId ||
        t.publishedVersionNumber === null
      )
        continue;
      manifestTemplates[t.id] = {
        kind: t.kind,
        name: t.name,
        isDefault: t.isDefault,
        versionId: t.publishedVersionId,
        versionNumber: t.publishedVersionNumber,
      };
    }
    const manifest: ThemeReleaseManifest = {
      schemaVersion: 1,
      templates: manifestTemplates,
      theme: await this.repo.appliedTheme(tx, store.id),
      presentations: await this.repo.publishedPresentations(
        tx,
        ctx.tenantId,
        store.id,
      ),
    };
    if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_MANIFEST_BYTES) {
      manifest.presentations = {};
      manifest.presentationsTruncated = true;
    }

    const pending = opts.completesRestore
      ? await this.repo.pending(tx, ctx.tenantId, store.id)
      : null;
    const created = await this.repo.insertRelease(tx, {
      tenantId: ctx.tenantId,
      storeId: store.id,
      source: pending ? 'restore' : 'publish',
      restoredFrom: pending?.releaseId ?? null,
      label:
        opts.label ??
        (pending ? `Restored from version ${pending.releaseNumber}` : null),
      manifest,
    });
    if (pending) await this.repo.clearPending(tx, ctx.tenantId, store.id);
    return { id: created.id, releaseNumber: created.releaseNumber };
  }

  /** A whole-theme publish that changed nothing: the restored draft already equals what is live, so there is nothing left pending. */
  async settlePending(
    tx: DbTx,
    ctx: OrgContext,
    store: StoreRef,
  ): Promise<void> {
    await this.repo.clearPending(tx, ctx.tenantId, store.id);
  }

  // ---- reading -------------------------------------------------------------------------------------------------

  async list(ctx: OrgContext): Promise<ReleaseSummaryDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const rows = await this.repo.list(
        tx,
        ctx.tenantId,
        store.id,
        HISTORY_LIMIT,
      );
      return this.summaries(tx, ctx, rows);
    });
  }

  async get(ctx: OrgContext, id: string): Promise<ReleaseDetailDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const release = await this.repo.get(tx, ctx.tenantId, store.id, id);
      if (!release) throw releaseNotFound();
      // The history, to find the previous version (how many pages changed) and the newest one (which is live).
      const all = await this.repo.list(
        tx,
        ctx.tenantId,
        store.id,
        HISTORY_LIMIT,
      );
      const [summary] = await this.summaries(tx, ctx, [release], all);
      return { ...summary!, pages: pagesOf(release) };
    });
  }

  async pendingRestore(ctx: OrgContext): Promise<PendingRestoreDto | null> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      return this.repo.pending(tx, ctx.tenantId, store.id);
    });
  }

  /**
   * Everything the storefront renderer needs to show an old version: its pages, the theme settings and the three shared parts,
   * read from the recorded versions. Read-only: nothing live and no draft is touched.
   */
  async preview(ctx: OrgContext, id: string): Promise<ReleasePreviewDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const release = await this.repo.get(tx, ctx.tenantId, store.id, id);
      if (!release) throw releaseNotFound();
      const pages: ReleasePreviewDto['pages'] = [];
      for (const [templateId, entry] of Object.entries(
        release.manifest.templates,
      )) {
        const version = await this.templates.getVersion(
          tx,
          ctx.tenantId,
          store.id,
          templateId,
          entry.versionId,
        );
        if (!version) continue;
        pages.push({
          templateId,
          kind: entry.kind,
          name: entry.name,
          isDefault: entry.isDefault,
          versionNumber: entry.versionNumber,
          document: version.document,
        });
      }
      const shared = (kind: string) =>
        pages.find((p) => p.kind === kind)?.document ?? null;
      const all = await this.repo.list(
        tx,
        ctx.tenantId,
        store.id,
        HISTORY_LIMIT,
      );
      const [summary] = await this.summaries(tx, ctx, [release], all);
      return {
        release: summary!,
        pages: pages.filter(
          (p) =>
            ![
              'theme_settings',
              'group_header',
              'group_footer',
              'group_announcement',
            ].includes(p.kind),
        ),
        theme: shared('theme_settings'),
        groups: {
          header: shared('group_header'),
          footer: shared('group_footer'),
          announcement: shared('group_announcement'),
        },
        storeSlug: store.slug,
      };
    });
  }

  // ---- restoring -----------------------------------------------------------------------------------------------

  /**
   * Loads a release into the DRAFT, in one transaction: every page's draft becomes the document it had in that version. Nothing goes
   * live and no history changes; the next publish records a new release marked "restored from". Drafts with unpublished changes are
   * only replaced when the caller confirms, and are first saved as backups. If any page cannot be restored, nothing is.
   */
  async restore(
    ctx: OrgContext,
    id: string,
    dto: RestoreReleaseDto,
    token: string,
  ): Promise<RestoreReleaseResultDto> {
    return this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        const store = await requireStore(tx, ctx);
        const release = await this.repo.get(tx, ctx.tenantId, store.id, id);
        if (!release) throw releaseNotFound();

        // Lock every page of the release in a fixed order, so two restores or a restore and a publish cannot deadlock.
        const entries = Object.entries(release.manifest.templates).sort(
          ([a], [b]) => (a < b ? -1 : 1),
        );
        type Step = {
          templateId: string;
          kind: string;
          name: string;
          document: Record<string, unknown>;
          draft: Record<string, unknown>;
          revision: number;
          changed: boolean;
          dirty: boolean;
          differsFromLive: boolean;
        };
        const steps: Step[] = [];
        const pages: RestoredPageDto[] = [];
        const problems: Record<string, string> = {};

        for (const [templateId, entry] of entries) {
          const current = await this.templates.lockTemplate(
            tx,
            ctx.tenantId,
            store.id,
            templateId,
          );
          if (!current || current.status !== 'active') {
            pages.push({
              templateId,
              kind: entry.kind,
              name: entry.name,
              action: 'skipped',
            });
            continue;
          }
          const target = await this.templates.getVersion(
            tx,
            ctx.tenantId,
            store.id,
            templateId,
            entry.versionId,
          );
          if (!target) {
            problems[entry.kind] =
              'The saved copy of this page could not be found.';
            continue;
          }
          const issues = validateTemplateDocument(target.document, {
            kind: current.kind,
            tenantId: ctx.tenantId,
          });
          if (issues.length) {
            Object.assign(problems, issuesToFieldErrors(entry.kind, issues));
            continue;
          }
          const live = current.publishedVersionId
            ? await this.templates.getVersion(
                tx,
                ctx.tenantId,
                store.id,
                templateId,
                current.publishedVersionId,
              )
            : null;
          const changed = !isDeepStrictEqual(current.draft, target.document);
          steps.push({
            templateId,
            kind: current.kind,
            name: entry.name,
            document: target.document,
            draft: current.draft,
            revision: current.revision,
            changed,
            // Unpublished work: the draft is not what is live (or the page was never published).
            dirty: !live || !isDeepStrictEqual(current.draft, live.document),
            differsFromLive:
              !live || !isDeepStrictEqual(live.document, target.document),
          });
        }
        if (Object.keys(problems).length)
          throw invalid(
            'This version cannot be restored. Nothing was changed.',
            problems,
            'RELEASE_NOT_RESTORABLE',
          );
        if (steps.length === 0)
          throw invalid(
            'None of the pages in this version exist any more.',
            undefined,
            'RELEASE_NOT_RESTORABLE',
          );

        // Someone else saved since the editor loaded: refuse before touching anything.
        for (const s of steps) {
          const expected = dto.expectedRevisions?.[s.templateId];
          if (expected !== undefined && expected !== s.revision)
            throw conflict(
              'Someone else changed this design. Reload to see their changes before restoring.',
              { [s.kind]: `Current revision is ${s.revision}.` },
              'REVISION_CONFLICT',
            );
        }
        const replacing = steps.filter((s) => s.changed && s.dirty);
        if (replacing.length && dto.confirmReplaceDrafts !== true)
          throw conflict(
            'Restoring would replace changes you have not published. Confirm to replace them; a backup is kept.',
            Object.fromEntries(
              replacing.map((s) => [s.kind, 'Has unpublished changes.']),
            ),
            'DRAFTS_WOULD_BE_REPLACED',
          );

        let backedUp = 0;
        for (const s of steps) {
          if (!s.changed) {
            pages.push({
              templateId: s.templateId,
              kind: s.kind,
              name: s.name,
              action: 'unchanged',
            });
            continue;
          }
          if (s.dirty) {
            await this.repo.insertBackup(tx, {
              tenantId: ctx.tenantId,
              storeId: store.id,
              templateId: s.templateId,
              document: s.draft,
              revision: s.revision,
              releaseId: release.id,
            });
            backedUp += 1;
          }
          const updated = await this.templates.updateDraft(tx, {
            tenantId: ctx.tenantId,
            storeId: store.id,
            id: s.templateId,
            draft: s.document,
            expectedRevision: s.revision,
          });
          if (!updated)
            throw conflict(
              'Someone else changed this design. Reload to see their changes before restoring.',
              { [s.kind]: 'Changed while restoring.' },
              'REVISION_CONFLICT',
            );
          pages.push({
            templateId: s.templateId,
            kind: s.kind,
            name: s.name,
            action: 'loaded',
          });
        }
        // Remember where this draft came from, until it is published or the store applies another theme.
        if (steps.some((s) => s.changed || s.differsFromLive))
          await this.repo.setPending(tx, ctx.tenantId, store.id, release.id);

        // Pictures a restored page uses that are no longer in storage: a warning (the storefront shows no picture there), not a failure.
        const warnings: RestoreReleaseResultDto['warnings'] = [];
        const byPath = new Map<string, string>();
        for (const s of steps)
          for (const path of imagePathsIn(s.document))
            if (!byPath.has(path)) byPath.set(path, s.kind);
        if (byPath.size > 0) {
          const missing = await this.storage.findMissing(token, [
            ...byPath.keys(),
          ]);
          for (const path of missing)
            warnings.push({
              type: 'missing_image',
              kind: byPath.get(path)!,
              path,
            });
        }

        return {
          releaseId: release.id,
          releaseNumber: release.releaseNumber,
          pages,
          draftsBackedUp: backedUp,
          warnings,
        };
      }),
    );
  }

  // ---- shared ---------------------------------------------------------------------------------------------------

  /** Adds the publisher, the live flag and the number of changed pages. `all` is the history, newest first. */
  private async summaries(
    tx: DbTx,
    ctx: OrgContext,
    rows: ReleaseRow[],
    all: ReleaseRow[] = rows,
  ): Promise<ReleaseSummaryDto[]> {
    const people = await this.repo.publishers(tx, ctx.tenantId, [
      ...new Set(
        rows.map((r) => r.publishedBy).filter((u): u is string => !!u),
      ),
    ]);
    const newest = all.reduce((n, r) => Math.max(n, r.releaseNumber), 0);
    return rows.map((r) => {
      const previous = all
        .filter((o) => o.releaseNumber < r.releaseNumber)
        .sort((a, b) => b.releaseNumber - a.releaseNumber)[0];
      const before = previous?.templates ?? {};
      const changedPages = Object.entries(r.templates).filter(
        ([templateId, entry]) =>
          before[templateId]?.versionId !== entry.versionId,
      ).length;
      return {
        id: r.id,
        releaseNumber: r.releaseNumber,
        source: r.source,
        label: r.label,
        publishedAt: r.publishedAt,
        publishedBy: r.publishedBy ? (people.get(r.publishedBy) ?? null) : null,
        restoredFrom:
          r.restoredFrom && r.restoredFromNumber !== null
            ? { id: r.restoredFrom, releaseNumber: r.restoredFromNumber }
            : null,
        isLive: r.releaseNumber === newest,
        pageCount: Object.keys(r.templates).length,
        changedPages,
      };
    });
  }
}

const pagesOf = (release: ReleaseWithManifest): ReleaseDetailDto['pages'] =>
  Object.entries(release.manifest.templates).map(([templateId, e]) => ({
    templateId,
    kind: e.kind,
    name: e.name,
    isDefault: e.isDefault,
    versionNumber: e.versionNumber,
  }));
