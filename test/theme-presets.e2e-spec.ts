import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncThemeCatalogue } from '../src/modules/themes/catalogue/sync.js';
import { PRESET_CATALOGUE } from '../src/modules/themes/catalogue/presets.js';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

const PRESET_TOTAL = Object.values(PRESET_CATALOGUE).flat().length;

type Client = Awaited<ReturnType<typeof as>>;
type Preset = {
  id: string;
  presetKey: string;
  isSelected: boolean;
  swatches: Record<string, string>;
};
type Colors = Record<string, string>;
const colorsOf = (doc: Record<string, unknown>) =>
  (doc as { settings: { colors: Colors } }).settings.colors;

describe.skipIf(!migrationsAvailable)('theme presets (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let strideId: string;
  let presets: Preset[];

  const seed = () =>
    t.db.asOwner((pg) => syncThemeCatalogue(drizzle(pg) as never));
  const count = async (table: string) =>
    (
      (await t.db.asOwner((pg) =>
        pg.query(`select count(*)::int as n from ${table}`),
      )) as { rows: { n: number }[] }
    ).rows[0]!.n;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    await seed();
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    const stride = (await alice.get('/themes/stride').expect(200)).body.data;
    strideId = stride.id;
  });

  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  it('seeds exactly three presets for Stride and none are duplicated by re-running the seed', async () => {
    expect(await count('theme_presets')).toBe(PRESET_TOTAL);
    await seed();
    await seed();
    expect(await count('theme_presets')).toBe(PRESET_TOTAL);

    presets = (await alice.get(`/themes/${strideId}/presets`).expect(200)).body
      .data;
    expect(presets.map((p) => p.presetKey)).toEqual(
      PRESET_CATALOGUE.stride!.map((p) => p.key),
    );
    expect(presets.every((p) => !p.isSelected)).toBe(true);
    expect(presets[0]!.swatches.primary).toMatch(/^#/);
  });

  it('shows one preset with its tokens, and 404s for others', async () => {
    const one = await alice
      .get(`/themes/${strideId}/presets/${presets[1]!.id}`)
      .expect(200);
    expect(one.body.data.tokens.colors.background).toBe('#0d1117');
    await alice
      .get(`/themes/${strideId}/presets/00000000-0000-4000-8000-000000000000`)
      .expect(404);
    await alice.get('/themes/not-a-uuid/presets').expect(400);
    await alice
      .get('/themes/00000000-0000-4000-8000-000000000000/presets')
      .expect(404);
  });

  it('needs a theme before a preset can be applied', async () => {
    await alice.get('/store/theme/configuration').expect(409);
    await alice
      .post('/store/theme/apply-preset', { presetId: presets[0]!.id })
      .expect(409);
  });

  it('applies a preset to the draft only, keeping content and the live storefront', async () => {
    await alice.post('/store/theme', { themeSlug: 'stride' }).expect(200);
    await alice.post('/store/theme/publish', {}).expect(200);
    const live = await alice.get('/store/theme/configuration').expect(200);
    expect(live.body.data.hasUnpublishedChanges).toBe(false);
    const liveColors = colorsOf(live.body.data.published.document);

    const night = presets.find((p) => p.presetKey === 'night-run')!;
    const res = await alice
      .post('/store/theme/apply-preset', {
        presetId: night.id,
        expectedRevision: live.body.data.draft.revision,
      })
      .expect(200);
    const data = res.body.data;
    expect(colorsOf(data.draft.document).background).toBe('#0d1117');
    expect(data.selectedPreset).toMatchObject({ presetKey: 'night-run' });
    expect(data.hasUnpublishedChanges).toBe(true);
    // Content and identity survive; the published design has not moved.
    const settings = (
      data.draft.document as { settings: Record<string, unknown> }
    ).settings;
    expect(settings.brand).toEqual({ look: 'sport' });
    expect(settings.pages).toBeDefined();
    expect(colorsOf(data.published.document)).toEqual(liveColors);
    const preview = await alice.get('/store/theme/preview').expect(200);
    expect(colorsOf(preview.body.data.theme).background).toBe('#0d1117');

    const list = await alice.get(`/themes/${strideId}/presets`).expect(200);
    expect(list.body.data.find((p: Preset) => p.isSelected).presetKey).toBe(
      'night-run',
    );
  });

  it('refuses a stale revision and keeps edits that were saved in the meantime', async () => {
    const cfg = (await alice.get('/store/theme/configuration').expect(200)).body
      .data;
    await alice
      .post('/store/theme/apply-preset', {
        presetId: presets[0]!.id,
        expectedRevision: cfg.draft.revision - 1,
      })
      .expect(409);
    expect(
      colorsOf(
        (await alice.get('/store/theme/configuration').expect(200)).body.data
          .draft.document,
      ).background,
    ).toBe('#0d1117');
  });

  it('saves customisations as a draft, validates them, and locks on revision', async () => {
    const cfg = (await alice.get('/store/theme/configuration').expect(200)).body
      .data;
    const doc = structuredClone(cfg.draft.document);
    doc.settings.colors.accent = '#ff00aa';
    const saved = await alice
      .put('/store/theme/configuration/draft', {
        document: doc,
        expectedRevision: cfg.draft.revision,
      })
      .expect(200);
    expect(colorsOf(saved.body.data.draft.document).accent).toBe('#ff00aa');
    expect(saved.body.data.selectedPreset.presetKey).toBe('night-run');

    await alice
      .put('/store/theme/configuration/draft', {
        document: doc,
        expectedRevision: cfg.draft.revision,
      })
      .expect(409);

    const bad = structuredClone(doc);
    bad.settings.colors.accent = 'pink';
    await alice
      .put('/store/theme/configuration/draft', {
        document: bad,
        expectedRevision: saved.body.data.draft.revision,
      })
      .expect(400);
  });

  it('keeps the live storefront until publish, then publishes the customised draft', async () => {
    const before = await alice.get('/public/storefronts/alpha-shop/theme');
    expect(colorsOf(before.body.data.theme).background).toBe('#ffffff');

    await alice.post('/store/theme/publish', {}).expect(200);
    const after = await alice
      .get('/public/storefronts/alpha-shop/theme')
      .expect(200);
    expect(colorsOf(after.body.data.theme)).toMatchObject({
      background: '#0d1117',
      accent: '#ff00aa',
    });
    expect(after.body.data).not.toHaveProperty('draft');
    const cfg = await alice.get('/store/theme/configuration').expect(200);
    expect(cfg.body.data.hasUnpublishedChanges).toBe(false);

    // Editing can continue after publishing without touching what is live.
    await alice
      .post('/store/theme/apply-preset', { presetId: presets[2]!.id })
      .expect(200);
    const still = await alice
      .get('/public/storefronts/alpha-shop/theme')
      .expect(200);
    expect(colorsOf(still.body.data.theme).background).toBe('#0d1117');
  });

  it('isolates stores: another store is unaffected and cannot reach a foreign preset state', async () => {
    await bob.get('/store/theme/configuration').expect(409);
    await bob.post('/store/theme', { themeSlug: 'stride' }).expect(200);
    const cfg = (await bob.get('/store/theme/configuration').expect(200)).body
      .data;
    expect(cfg.selectedPreset).toBeNull();
    expect(colorsOf(cfg.draft.document).background).toBe('#ffffff');
    const list = await bob.get(`/themes/${strideId}/presets`).expect(200);
    expect(list.body.data.some((p: Preset) => p.isSelected)).toBe(false);
    const theirs = await bob.get('/public/storefronts/beta-shop/theme');
    expect(theirs.body.data.theme).toBeNull();
  });

  it('lets read-only members look but not change anything', async () => {
    const reader = await as(t, w.members.reader, w.tenantA);
    await reader.get('/store/theme/configuration').expect(200);
    await reader.get(`/themes/${strideId}/presets`).expect(200);
    await reader
      .post('/store/theme/apply-preset', { presetId: presets[0]!.id })
      .expect(403);
  });

  /** A fingerprint of every row a store owns (designs, published versions, applied theme and chosen preset). */
  const storeRows = async () =>
    (
      (await t.db.asOwner((pg) =>
        pg.query(`select
          (select md5(coalesce(string_agg(x::text, '|' order by x.id::text), '')) from templates x) as templates,
          (select md5(coalesce(string_agg(x::text, '|' order by x.id::text), '')) from template_versions x) as versions,
          (select md5(coalesce(string_agg(x::text, '|' order by x.store_id::text), '')) from store_themes x) as store_themes`),
      )) as { rows: Record<string, string>[] }
    ).rows[0]!;

  it('re-seeding never changes a row a store owns', async () => {
    const before = await storeRows();
    const config = (await alice.get('/store/theme/configuration').expect(200))
      .body.data;
    await seed();
    await seed();
    expect(await storeRows()).toEqual(before);
    expect(
      (await alice.get('/store/theme/configuration').expect(200)).body.data,
    ).toEqual(config);
    expect(await count('theme_presets')).toBe(PRESET_TOTAL);
  });

  it('a new preset version archives the old one and leaves stores on the version they applied', async () => {
    const before = await storeRows();
    const config = (await alice.get('/store/theme/configuration').expect(200))
      .body.data;
    const next = {
      stride: PRESET_CATALOGUE.stride!.map((p) =>
        p.key === 'studio-clay'
          ? {
              ...p,
              version: 2,
              tokens: {
                colors: { ...p.tokens.colors, background: '#f5efe6' },
              },
            }
          : p,
      ),
    };
    for (let i = 0; i < 2; i += 1)
      await t.db.asOwner((pg) =>
        syncThemeCatalogue(drizzle(pg) as never, next),
      );
    expect(await count('theme_presets')).toBe(PRESET_TOTAL + 1);

    const list = (await alice.get(`/themes/${strideId}/presets`).expect(200))
      .body.data as (Preset & { version: number })[];
    expect(list.map((p) => p.presetKey)).toEqual([
      'track-day',
      'night-run',
      'studio-clay',
    ]);
    const clay = list.find((p) => p.presetKey === 'studio-clay')!;
    expect(clay.version).toBe(2);

    // Alice's design, published version and chosen preset did not move.
    expect(await storeRows()).toEqual(before);
    const after = (await alice.get('/store/theme/configuration').expect(200))
      .body.data;
    expect(after.draft).toEqual(config.draft);
    expect(after.selectedPreset).toEqual(config.selectedPreset);

    // Applying it now gives the new version.
    const res = await alice
      .post('/store/theme/apply-preset', { presetId: clay.id })
      .expect(200);
    expect(res.body.data.selectedPreset.version).toBe(2);
    expect(colorsOf(res.body.data.draft.document).background).toBe('#f5efe6');
  });

  it('recolours the footer, announcement bar and bands of another theme, and keeps colours the merchant chose', async () => {
    await bob.post('/store/theme', { themeSlug: 'atelier' }).expect(200);
    const atelier = (await bob.get('/themes/atelier').expect(200)).body.data;
    const list = (await bob.get(`/themes/${atelier.id}/presets`).expect(200))
      .body.data as Preset[];
    expect(list.map((p) => p.presetKey)).toEqual([
      'gallery-white',
      'bone-and-ink',
      'noir-edit',
    ]);

    type Doc = {
      sections: Record<
        string,
        { type: string; settings: Record<string, string> }
      >;
    };
    const read = async (kind: string) => {
      const row = (
        (await bob.get('/store/templates').expect(200)).body.data as {
          id: string;
          kind: string;
        }[]
      ).find((x) => x.kind === kind)!;
      return (await bob.get(`/store/templates/${row.id}`).expect(200)).body
        .data as { id: string; revision: number; document: Doc };
    };
    const settingsOfType = (d: Doc, type: string) =>
      Object.values(d.sections).find((s) => s.type === type)!.settings;

    // The theme ships a charcoal footer.
    expect(
      settingsOfType((await read('group_footer')).document, 'footer')
        .backgroundColor,
    ).toBe('#1c1917');

    const noir = list.find((p) => p.presetKey === 'noir-edit')!;
    await bob
      .post('/store/theme/apply-preset', { presetId: noir.id })
      .expect(200);
    const footer = await read('group_footer');
    expect(settingsOfType(footer.document, 'footer')).toMatchObject({
      backgroundColor: '#1b1c1f',
      textColor: '#d9d4c9',
    });
    expect(
      settingsOfType(
        (await read('group_announcement')).document,
        'announcement-bar',
      ).backgroundColor,
    ).toBe('#1b1c1f');
    const index = (await read('index')).document;
    expect(settingsOfType(index, 'promotional-banner').backgroundColor).toBe(
      '#d6b36a',
    );
    expect(settingsOfType(index, 'hero').accentColor).toBe('#d6b36a');

    // The merchant picks their own footer text colour.
    const custom = structuredClone(footer.document);
    settingsOfType(custom, 'footer').textColor = '#ff00aa';
    await bob
      .put(`/store/templates/${footer.id}/draft`, {
        document: custom,
        expectedRevision: footer.revision,
      })
      .expect(200);

    // Switching to another preset recolours what they did not choose and keeps what they did.
    const gallery = list.find((p) => p.presetKey === 'gallery-white')!;
    await bob
      .post('/store/theme/apply-preset', { presetId: gallery.id })
      .expect(200);
    expect(
      settingsOfType((await read('group_footer')).document, 'footer'),
    ).toMatchObject({ backgroundColor: '#111111', textColor: '#ff00aa' });
    expect(
      settingsOfType(
        (await read('group_announcement')).document,
        'announcement-bar',
      ).backgroundColor,
    ).toBe('#111111');

    // Nothing of this reached another store.
    const aliceFooter = (
      (await alice.get('/store/templates').expect(200)).body.data as {
        id: string;
        kind: string;
      }[]
    ).find((x) => x.kind === 'group_footer')!;
    const aliceDoc = (
      await alice.get(`/store/templates/${aliceFooter.id}`).expect(200)
    ).body.data.document as Doc;
    expect(settingsOfType(aliceDoc, 'footer').backgroundColor).not.toBe(
      '#111111',
    );
  });
});
