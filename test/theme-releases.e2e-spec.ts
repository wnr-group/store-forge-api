import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rowsOf } from '../src/database/database.service.js';
import { syncThemeCatalogue } from '../src/modules/themes/catalogue/sync.js';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Template = {
  id: string;
  kind: string;
  revision: number;
  isDefault: boolean;
  publicationState: string;
  document?: Record<string, unknown>;
};
type Release = {
  id: string;
  releaseNumber: number;
  source: string;
  label: string | null;
  publishedAt: string;
  publishedBy: {
    userId: string;
    name: string | null;
    email: string | null;
  } | null;
  restoredFrom: { id: string; releaseNumber: number } | null;
  isLive: boolean;
  pageCount: number;
  changedPages: number;
};

/** What shoppers get: the database function behind the public storefront. */
async function liveLayout(t: TestApp, slug: string) {
  const rows = await t.db.service.withPublic(async (tx) =>
    rowsOf<{ layout: Record<string, unknown> | null }>(
      await tx.execute(
        sql`select public.get_public_template_layout(${slug}, 'index') as layout`,
      ),
    ),
  );
  return rows[0]!.layout;
}

describe.skipIf(!migrationsAvailable)('theme version history (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;
  let ownerSql: (
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    await db.asOwner((pg) => syncThemeCatalogue(drizzle(pg) as never));
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    reader = await as(t, w.members.reader, w.tenantA);
    ownerSql = (text, params) =>
      db.asOwner((pg) => pg.query(text, params)) as never;
  });

  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  const templatesOf = async (c: Client): Promise<Template[]> =>
    (await c.get('/store/templates').expect(200)).body.data;
  const byKind = (list: Template[], kind: string) =>
    list.find((x) => x.kind === kind && (x.isDefault || kind.includes('_')))!;
  const releasesOf = async (c: Client): Promise<Release[]> =>
    (await c.get('/store/theme/releases').expect(200)).body.data;

  /** Edits the logo text in the header's draft and returns the saved page. */
  const setLogoText = async (c: Client, text: string) => {
    const head = byKind(await templatesOf(c), 'group_header');
    const detail = (await c.get(`/store/templates/${head.id}`).expect(200)).body
      .data as Template;
    const doc = structuredClone(detail.document!) as {
      sections: Record<
        string,
        { type: string; settings: Record<string, unknown> }
      >;
    };
    const key = Object.keys(doc.sections).find(
      (k) => doc.sections[k]!.type === 'header',
    )!;
    Object.assign(doc.sections[key]!.settings, {
      logoType: 'text',
      logoText: text,
    });
    return (
      await c
        .put(`/store/templates/${head.id}/draft`, {
          document: doc,
          expectedRevision: detail.revision,
        })
        .expect(200)
    ).body.data as Template;
  };
  const draftText = async (c: Client) => {
    const head = byKind(await templatesOf(c), 'group_header');
    const detail = (await c.get(`/store/templates/${head.id}`).expect(200)).body
      .data as Template;
    return JSON.stringify(detail.document);
  };
  const publish = (c: Client, label?: string) =>
    c.post('/store/theme/publish', label ? { label } : {});

  describe('recording', () => {
    it('keeps nothing before the first publish', async () => {
      await alice.post('/store/theme', { themeSlug: 'plain' }).expect(200);
      expect(await releasesOf(alice)).toEqual([]);
      expect(
        (await alice.get('/store/theme/releases/pending').expect(200)).body
          .data,
      ).toBeNull();
    });

    it('records version 1 of the whole theme when it is published, with who and when', async () => {
      await setLogoText(alice, 'Brand 1');
      await publish(alice, 'Launch').expect(200);
      const list = await releasesOf(alice);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        releaseNumber: 1,
        source: 'publish',
        label: 'Launch',
        isLive: true,
        pageCount: 7,
        changedPages: 7,
        restoredFrom: null,
        publishedBy: {
          userId: w.alice,
          name: 'Alice Owner',
          email: 'alice@example.test',
        },
      });
      expect(new Date(list[0]!.publishedAt).getTime()).toBeGreaterThan(0);
      const detail = (
        await alice.get(`/store/theme/releases/${list[0]!.id}`).expect(200)
      ).body.data;
      expect(detail.pages.map((p: { kind: string }) => p.kind).sort()).toEqual([
        'collection',
        'group_announcement',
        'group_footer',
        'group_header',
        'index',
        'product',
        'theme_settings',
      ]);
    });

    it('records nothing when a publish changes nothing', async () => {
      await publish(alice).expect(200);
      expect(await releasesOf(alice)).toHaveLength(1);
    });

    it('adds version 2 with only the changed page counted, and the newest is the live one', async () => {
      await setLogoText(alice, 'Brand 2');
      await publish(alice).expect(200);
      const list = await releasesOf(alice);
      expect(
        list.map((r) => [r.releaseNumber, r.isLive, r.changedPages]),
      ).toEqual([
        [2, true, 1],
        [1, false, 7],
      ]);
    });

    it('records a single page publish too, as its own version', async () => {
      const head = await setLogoText(alice, 'Brand 3');
      await alice.post(`/store/templates/${head.id}/publish`, {}).expect(200);
      const list = await releasesOf(alice);
      expect(list.map((r) => r.releaseNumber)).toEqual([3, 2, 1]);
      expect(list[0]).toMatchObject({
        isLive: true,
        changedPages: 1,
        source: 'publish',
      });
      // Back to the state the next tests expect: live and draft are both "Brand 2".
      await setLogoText(alice, 'Brand 2');
      await publish(alice).expect(200);
      expect((await releasesOf(alice)).map((r) => r.releaseNumber)).toEqual([
        4, 3, 2, 1,
      ]);
    });
  });

  describe('preview', () => {
    it('shows an old version exactly as it was, including the logo settings, without touching live or the draft', async () => {
      const list = await releasesOf(alice);
      const v1 = list.find((r) => r.releaseNumber === 1)!;
      const before = await draftText(alice);
      const liveBefore = JSON.stringify(await liveLayout(t, 'alpha-shop'));

      const p = (
        await alice.get(`/store/theme/releases/${v1.id}/preview`).expect(200)
      ).body.data;
      expect(p.release).toMatchObject({ releaseNumber: 1, isLive: false });
      expect(p.storeSlug).toBe('alpha-shop');
      expect(p.pages.map((x: { kind: string }) => x.kind).sort()).toEqual([
        'collection',
        'index',
        'product',
      ]);
      expect(p.theme).toBeTruthy();
      expect(JSON.stringify(p.groups.header)).toContain('"logoText":"Brand 1"');
      expect(JSON.stringify(p.groups.footer)).toBeTruthy();

      const v4 = list.find((r) => r.releaseNumber === 4)!;
      const latest = (
        await alice.get(`/store/theme/releases/${v4.id}/preview`).expect(200)
      ).body.data;
      expect(JSON.stringify(latest.groups.header)).toContain(
        '"logoText":"Brand 2"',
      );

      expect(await draftText(alice)).toBe(before);
      expect(JSON.stringify(await liveLayout(t, 'alpha-shop'))).toBe(
        liveBefore,
      );
    });
  });

  describe('restoring', () => {
    let v1: Release;

    beforeAll(async () => {
      v1 = (await releasesOf(alice)).find((r) => r.releaseNumber === 1)!;
    });

    it('loads an old version into the draft only: nothing goes live and no version is added', async () => {
      const res = await alice
        .post(`/store/theme/releases/${v1.id}/restore`, {})
        .expect(200);
      const data = res.body.data;
      expect(data).toMatchObject({ releaseNumber: 1, draftsBackedUp: 0 });
      const actions = Object.fromEntries(
        data.pages.map((p: { kind: string; action: string }) => [
          p.kind,
          p.action,
        ]),
      );
      expect(actions.group_header).toBe('loaded');
      expect(actions.index).toBe('unchanged');

      expect(await draftText(alice)).toContain('"logoText":"Brand 1"');
      expect(JSON.stringify(await liveLayout(t, 'alpha-shop'))).toContain(
        '"logoText":"Brand 2"',
      );
      expect(await releasesOf(alice)).toHaveLength(4);
      const pending = (
        await alice.get('/store/theme/releases/pending').expect(200)
      ).body.data;
      expect(pending).toMatchObject({ releaseId: v1.id, releaseNumber: 1 });
      const states = (await templatesOf(alice)).map((x) => x.publicationState);
      expect(states).toContain('published_with_changes');
    });

    it('refuses to replace unpublished changes unless confirmed, and keeps them as a backup when confirmed', async () => {
      await setLogoText(alice, 'Work in progress');
      const res = await alice
        .post(`/store/theme/releases/${v1.id}/restore`, {})
        .expect(409);
      expect(res.body.error.code).toBe('DRAFTS_WOULD_BE_REPLACED');
      expect(JSON.stringify(res.body.error.details)).toContain('group_header');
      expect(await draftText(alice)).toContain('Work in progress');

      const ok = await alice
        .post(`/store/theme/releases/${v1.id}/restore`, {
          confirmReplaceDrafts: true,
        })
        .expect(200);
      expect(ok.body.data.draftsBackedUp).toBe(1);
      expect(await draftText(alice)).toContain('"logoText":"Brand 1"');
      const backups = await ownerSql(
        `select document::text as d, reason, release_id from theme_draft_backups order by created_at desc`,
      );
      expect(backups.rows).toHaveLength(1);
      expect(String(backups.rows[0]!.d)).toContain('Work in progress');
      expect(backups.rows[0]).toMatchObject({
        reason: 'restore',
        release_id: v1.id,
      });
    });

    it('refuses when the page changed since the editor loaded it, and changes nothing', async () => {
      const head = byKind(await templatesOf(alice), 'group_header');
      const stale = head.revision - 1;
      const before = await draftText(alice);
      await setLogoText(alice, 'Edited elsewhere');
      const res = await alice
        .post(`/store/theme/releases/${v1.id}/restore`, {
          confirmReplaceDrafts: true,
          expectedRevisions: { [head.id]: stale },
        })
        .expect(409);
      expect(res.body.error.code).toBe('REVISION_CONFLICT');
      expect(await draftText(alice)).toContain('Edited elsewhere');
      expect(before).toContain('Brand 1');
      // Put the restore back for the publish test below.
      await alice
        .post(`/store/theme/releases/${v1.id}/restore`, {
          confirmReplaceDrafts: true,
        })
        .expect(200);
    });

    it('turns into a NEW version when published, linked to the one it came from, and clears the pending marker', async () => {
      await publish(alice).expect(200);
      const list = await releasesOf(alice);
      expect(list.map((r) => r.releaseNumber)).toEqual([5, 4, 3, 2, 1]);
      expect(list[0]).toMatchObject({
        source: 'restore',
        isLive: true,
        label: 'Restored from version 1',
        restoredFrom: { id: v1.id, releaseNumber: 1 },
      });
      expect(
        (await alice.get('/store/theme/releases/pending').expect(200)).body
          .data,
      ).toBeNull();
      expect(JSON.stringify(await liveLayout(t, 'alpha-shop'))).toContain(
        '"logoText":"Brand 1"',
      );
    });

    it('keeps every earlier version intact and previewable, so a restore is reversible', async () => {
      const list = await releasesOf(alice);
      const v4 = list.find((r) => r.releaseNumber === 4)!;
      const p = (
        await alice.get(`/store/theme/releases/${v4.id}/preview`).expect(200)
      ).body.data;
      expect(JSON.stringify(p.groups.header)).toContain('"logoText":"Brand 2"');
      // Going back is just another restore, and publishing it makes version 6.
      await alice
        .post(`/store/theme/releases/${v4.id}/restore`, {})
        .expect(200);
      await publish(alice).expect(200);
      const after = await releasesOf(alice);
      expect(after.map((r) => r.releaseNumber)).toEqual([6, 5, 4, 3, 2, 1]);
      expect(after[0]).toMatchObject({
        source: 'restore',
        restoredFrom: { releaseNumber: 4 },
      });
      expect(JSON.stringify(await liveLayout(t, 'alpha-shop'))).toContain(
        '"logoText":"Brand 2"',
      );
    });

    it('restoring what is live changes nothing and leaves nothing pending', async () => {
      const live = (await releasesOf(alice)).find((r) => r.isLive)!;
      const res = await alice
        .post(`/store/theme/releases/${live.id}/restore`, {})
        .expect(200);
      expect(
        res.body.data.pages.every(
          (p: { action: string }) => p.action === 'unchanged',
        ),
      ).toBe(true);
      expect(
        (await alice.get('/store/theme/releases/pending').expect(200)).body
          .data,
      ).toBeNull();
    });

    it('applying another theme clears a pending restore', async () => {
      const v1b = (await releasesOf(alice)).find((r) => r.releaseNumber === 1)!;
      await alice
        .post(`/store/theme/releases/${v1b.id}/restore`, {})
        .expect(200);
      expect(
        (await alice.get('/store/theme/releases/pending').expect(200)).body
          .data,
      ).not.toBeNull();
      await alice.post('/store/theme', { themeSlug: 'atelier' }).expect(200);
      expect(
        (await alice.get('/store/theme/releases/pending').expect(200)).body
          .data,
      ).toBeNull();
    });

    it('is all or nothing: a page that cannot be restored stops the whole restore', async () => {
      const list = await templatesOf(alice);
      const index = byKind(list, 'index');
      const head = byKind(list, 'group_header');
      const live = (await releasesOf(alice)).find((r) => r.isLive)!;
      const manifest = (
        await ownerSql(`select manifest from theme_releases where id = $1`, [
          live.id,
        ])
      ).rows[0]!.manifest as {
        templates: Record<string, { versionId: string }>;
      };
      // A version whose document is not valid for the header (a hero section), inserted behind the API's back.
      const bad = (
        await ownerSql(
          `insert into template_versions (tenant_id, store_id, template_id, document, source)
           values ($1, $2, $3, $4::jsonb, 'migration') returning id, version_number`,
          [
            w.tenantA,
            w.storeA,
            head.id,
            JSON.stringify({
              schemaVersion: 1,
              layout: 'classic',
              sections: {
                x: { type: 'hero', settings: {}, blocks: {}, block_order: [] },
              },
              order: ['x'],
            }),
          ],
        )
      ).rows[0]!;
      const broken = (
        await ownerSql(
          `insert into theme_releases (tenant_id, store_id, source, label, manifest)
           values ($1, $2, 'migration', 'Broken', $3::jsonb) returning id`,
          [
            w.tenantA,
            w.storeA,
            JSON.stringify({
              schemaVersion: 1,
              templates: {
                [index.id]: {
                  kind: 'index',
                  name: 'Home',
                  isDefault: true,
                  versionId: manifest.templates[index.id]!.versionId,
                  versionNumber: 1,
                },
                [head.id]: {
                  kind: 'group_header',
                  name: 'Header',
                  isDefault: true,
                  versionId: bad.id,
                  versionNumber: bad.version_number,
                },
              },
            }),
          ],
        )
      ).rows[0]!;
      const draftsBefore = JSON.stringify(
        (await templatesOf(alice)).map((x) => [x.id, x.revision]),
      );
      try {
        const res = await alice
          .post(`/store/theme/releases/${broken.id}/restore`, {
            confirmReplaceDrafts: true,
          })
          .expect(400);
        expect(res.body.error.code).toBe('RELEASE_NOT_RESTORABLE');
        expect(
          Object.keys(res.body.error.details ?? {}).some((k) =>
            k.startsWith('group_header'),
          ),
        ).toBe(true);
        expect(
          JSON.stringify(
            (await templatesOf(alice)).map((x) => [x.id, x.revision]),
          ),
        ).toBe(draftsBefore);
      } finally {
        // The planted rows are not part of the history the next tests look at.
        await ownerSql(`delete from theme_releases where id = $1`, [broken.id]);
        await ownerSql(`delete from template_versions where id = $1`, [bad.id]);
      }
    });
  });

  describe('immutability', () => {
    it('cannot be changed or removed by the application role', async () => {
      const [first] = (await releasesOf(alice)).slice(-1);
      for (const statement of [
        `update public.theme_releases set label = 'x' where id = '${first!.id}'`,
        `delete from public.theme_releases where id = '${first!.id}'`,
        `update public.theme_draft_backups set reason = 'restore'`,
        `delete from public.theme_draft_backups`,
        `update public.template_versions set label = 'x'`,
        `delete from public.template_versions`,
      ])
        await expect(
          t.db.service.withUser(w.alice, async (tx) => {
            await tx.execute(sql.raw(statement));
          }),
          statement,
        ).rejects.toThrow();
    });

    it('cannot be updated even by a privileged connection', async () => {
      await expect(
        ownerSql(`update theme_releases set label = 'tampered'`),
      ).rejects.toThrow(/immutable/);
      await expect(
        ownerSql(`update theme_draft_backups set reason = 'restore'`),
      ).rejects.toThrow(/immutable/);
    });

    it('numbers strictly per store, without gaps or repeats', async () => {
      const rows = (
        await ownerSql(
          `select release_number from theme_releases where store_id = $1 order by release_number`,
          [w.storeA],
        )
      ).rows.map((r) => Number(r.release_number));
      expect(rows).toEqual(rows.map((_, i) => i + 1));
    });
  });

  describe('permissions', () => {
    it('lets a read-only member browse and preview, but not restore', async () => {
      const list = await releasesOf(reader);
      expect(list.length).toBeGreaterThan(0);
      await reader.get(`/store/theme/releases/${list[0]!.id}`).expect(200);
      await reader
        .get(`/store/theme/releases/${list[0]!.id}/preview`)
        .expect(200);
      await reader
        .post(`/store/theme/releases/${list[0]!.id}/restore`, {})
        .expect(403);
    });

    it('requires a signed-in member of an organization', async () => {
      const { anonymous } = await import('./support/app.js');
      await anonymous(t).get('/store/theme/releases').expect(401);
      const carol = await as(t, w.carol);
      await carol.get('/store/theme/releases').expect(404);
    });
  });

  describe('tenant and store isolation', () => {
    let aliceRelease: Release;
    let bobRelease: Release;

    beforeAll(async () => {
      aliceRelease = (await releasesOf(alice))[0]!;
      await bob.post('/store/theme', { themeSlug: 'plain' }).expect(200);
      await publish(bob, 'Bob launch').expect(200);
      bobRelease = (await releasesOf(bob))[0]!;
    });

    it('shows each tenant only its own history, numbered from 1', async () => {
      const b = await releasesOf(bob);
      expect(b).toHaveLength(1);
      expect(b[0]).toMatchObject({ releaseNumber: 1, label: 'Bob launch' });
      expect(
        (await releasesOf(alice)).some((r) => r.id === bobRelease.id),
      ).toBe(false);
    });

    it("hides another tenant's version behind 404, for reading, previewing and restoring", async () => {
      await alice.get(`/store/theme/releases/${bobRelease.id}`).expect(404);
      await alice
        .get(`/store/theme/releases/${bobRelease.id}/preview`)
        .expect(404);
      await alice
        .post(`/store/theme/releases/${bobRelease.id}/restore`, {
          confirmReplaceDrafts: true,
        })
        .expect(404);
      await bob.get(`/store/theme/releases/${aliceRelease.id}`).expect(404);
      await bob
        .post(`/store/theme/releases/${aliceRelease.id}/restore`, {})
        .expect(404);
      await bob.get(`/store/theme/releases/${randomUUID()}`).expect(404);
    });

    it('ignores a forged organization header', async () => {
      const forged = await as(t, w.alice, w.tenantB);
      await forged.get('/store/theme/releases').expect(403);
    });

    it('is blocked by row level security even when the service is bypassed', async () => {
      const rows = await t.db.service.withUser(w.bob, async (tx) =>
        rowsOf(
          await tx.execute(
            sql.raw(
              `select id from public.theme_releases where tenant_id = '${w.tenantA}'`,
            ),
          ),
        ),
      );
      expect(rows).toHaveLength(0);
    });

    it("keeps a tenant's two stores apart: separate numbering, and neither can see or restore the other's versions", async () => {
      const s1 = w.storeA;
      const s2 = (
        await alice.post('/stores', { name: 'Alpha Two' }).expect(201)
      ).body.data.id as string;
      const two = await as(t, w.alice, undefined, { store: s2 });
      await two.post('/store/theme', { themeSlug: 'plain' }).expect(200);
      expect(await releasesOf(two)).toEqual([]);
      await publish(two, 'Store two launch').expect(200);
      const twoList = await releasesOf(two);
      expect(twoList).toHaveLength(1);
      expect(twoList[0]).toMatchObject({
        releaseNumber: 1,
        label: 'Store two launch',
      });

      const one = await as(t, w.alice, undefined, { store: s1 });
      const oneList = await releasesOf(one);
      expect(oneList.some((r) => r.id === twoList[0]!.id)).toBe(false);
      expect(oneList.length).toBeGreaterThan(1);

      // A version of store 1 is not reachable from store 2, nor the other way round.
      await two.get(`/store/theme/releases/${oneList[0]!.id}`).expect(404);
      await two
        .get(`/store/theme/releases/${oneList[0]!.id}/preview`)
        .expect(404);
      await two
        .post(`/store/theme/releases/${oneList[0]!.id}/restore`, {
          confirmReplaceDrafts: true,
        })
        .expect(404);
      await one.get(`/store/theme/releases/${twoList[0]!.id}`).expect(404);
      await one
        .post(`/store/theme/releases/${twoList[0]!.id}/restore`, {})
        .expect(404);
      expect(
        (await two.get('/store/theme/releases/pending').expect(200)).body.data,
      ).toBeNull();
    });
  });

  describe('history that existed before versions were numbered', () => {
    it('is rebuilt into releases by the migration: one per publish, the whole theme in each', async () => {
      const [storeRow] = (
        await ownerSql(
          `select id from stores where tenant_id = $1 order by created_at limit 1`,
          [w.tenantA],
        )
      ).rows;
      const store = storeRow!.id as string;
      const before = (
        await ownerSql(
          `select release_number, published_at, manifest -> 'templates' as templates
           from theme_releases where store_id = $1 order by release_number`,
          [store],
        )
      ).rows;
      // Forget the releases (as a store would be before the migration), then run the migration's back-fill statement again.
      await ownerSql(`delete from theme_pending_restores`);
      await ownerSql(`delete from theme_draft_backups`);
      await ownerSql(`delete from theme_releases where store_id = $1`, [store]);
      const migration = readFileSync(
        'src/database/migrations/0090_theme_releases.sql',
        'utf8',
      );
      const backfill = migration.slice(
        migration.indexOf('INSERT INTO public.theme_releases'),
      );
      await ownerSql(backfill);

      const after = (
        await ownerSql(
          `select release_number, source, published_by, manifest -> 'templates' as templates
           from theme_releases where store_id = $1 order by release_number`,
          [store],
        )
      ).rows;
      const groups = (
        await ownerSql(
          `select count(distinct published_at)::int as n from template_versions where store_id = $1`,
          [store],
        )
      ).rows[0]!.n as number;
      expect(after).toHaveLength(groups);
      expect(after.map((r) => Number(r.release_number))).toEqual(
        after.map((_, i) => i + 1),
      );
      expect(after.every((r) => r.source === 'migration')).toBe(true);
      expect(after.length).toBeGreaterThan(0);
      expect(before.length).toBeGreaterThan(0);

      // The newest rebuilt release lists exactly the versions that are live now.
      const live = (
        await ownerSql(
          `select t.id, v.id as version_id from templates t join template_versions v on v.id = t.published_version_id
           where t.store_id = $1 and t.status = 'active'`,
          [store],
        )
      ).rows;
      const newest = after[after.length - 1]!.templates as Record<
        string,
        { versionId: string }
      >;
      expect(Object.keys(newest).sort()).toEqual(
        live.map((r) => r.id as string).sort(),
      );
      for (const r of live)
        expect(newest[r.id as string]!.versionId).toBe(r.version_id);
      // The first rebuilt release already holds the whole theme of that time (every page that had a version).
      const first = after[0]!.templates as Record<string, unknown>;
      expect(Object.keys(first).length).toBeGreaterThanOrEqual(7);

      // And the API reads them like any other.
      const list = await releasesOf(alice);
      expect(list.map((r) => r.releaseNumber)).toEqual(
        after.map((r) => Number(r.release_number)).reverse(),
      );
      expect(list[0]!.isLive).toBe(true);
      expect(list.every((r) => r.source === 'migration')).toBe(true);
    });
  });
});
