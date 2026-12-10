import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncThemeCatalogue } from '../src/modules/themes/catalogue/sync.js';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Settings = Record<string, Record<string, unknown>>;
type Doc = { schemaVersion: number; settings: Settings };
type Template = { id: string; kind: string; revision: number };

/**
 * The tests build on each other, in order. `POST /store/theme` allows 10 calls a minute per address and this file
 * makes exactly 10: a new case that applies a theme belongs in another file (or must reuse a call below).
 */
describe.skipIf(!migrationsAvailable)(
  'brand settings across theme switches (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let alice: Client;
    let bob: Client;
    let own: Record<string, unknown>;

    beforeAll(async () => {
      const db = await createTestDb();
      w = await seedWorld(db);
      await db.asOwner((pg) => syncThemeCatalogue(drizzle(pg) as never));
      t = await createTestApp(db);
      alice = await as(t, w.alice);
      bob = await as(t, w.bob);
      own = {
        favicon: { path: `${w.tenantA}/store/favicon.png` },
        shareImage: { path: `${w.tenantA}/store/share.jpg`, alt: 'Alpha' },
        whatsappEnabled: false,
        whatsappNumber: '+919876543210',
        whatsappMessage: '',
        allowSearchIndexing: false,
      };
    });

    afterAll(async () => {
      await t?.close();
      await t?.db.close();
    });

    const apply = (c: Client, themeSlug: string) =>
      c.post('/store/theme', { themeSlug });

    const draftOf = async (c: Client) =>
      (await c.get('/store/theme/configuration').expect(200)).body.data
        .draft as { revision: number; document: Doc };

    const settingsOf = async (c: Client) =>
      (await draftOf(c)).document.settings;

    const edit = async (c: Client, change: (settings: Settings) => void) => {
      const { revision, document } = await draftOf(c);
      change(document.settings);
      await c
        .put('/store/theme/configuration/draft', {
          document,
          expectedRevision: revision,
        })
        .expect(200);
    };

    const themeSettingsOf = async (slug: string) =>
      (await alice.get(`/themes/${slug}`).expect(200)).body.data.documents
        .theme_settings.settings as Settings;

    const liveSettings = async () => {
      const res = await alice
        .get('/public/storefronts/alpha-shop/layout?kind=index')
        .expect(200);
      return (res.body.data.theme as Doc).settings;
    };

    const templatesOf = async (c: Client): Promise<Template[]> =>
      (await c.get('/store/templates').expect(200)).body.data;

    it('keeps all six on a switch and replaces everything else, without touching the live store', async () => {
      await apply(alice, 'atelier').expect(200); // 1
      await edit(alice, (s) => {
        s.brand = { ...own, slogan: 'Not preserved' };
        s.colors!.primary = '#123456';
        s.social = { instagram: 'https://instagram.com/alpha' };
        s.layout!.categoryNavigation = true;
      });
      await alice.post('/store/theme/publish', {}).expect(200);
      const liveBefore = await liveSettings();

      await apply(alice, 'stride').expect(200); // 2

      const stride = await themeSettingsOf('stride');
      expect(await settingsOf(alice)).toEqual({
        ...stride,
        brand: { ...own, look: 'sport' },
      });
      expect(await liveSettings()).toEqual(liveBefore);
    });

    it('keeps them over repeated switches, each theme bringing its own look', async () => {
      await apply(alice, 'maison').expect(200); // 3
      expect((await settingsOf(alice)).brand).toEqual({
        ...own,
        look: 'boutique',
      });

      // Plain has no brand group, so Maison's look must not follow.
      await apply(alice, 'plain').expect(200); // 4
      expect(await settingsOf(alice)).toEqual({
        ...(await themeSettingsOf('plain')),
        brand: own,
      });

      await alice.post('/store/theme/publish', {}).expect(200);
      expect((await liveSettings()).brand).toEqual(own);
    });

    it('counts a draft as replaced only when it differs from what is written', async () => {
      const same = await apply(alice, 'plain').expect(200); // 5
      expect(same.body.data.draftsReplaced).toBe(0);

      await edit(alice, (s) => {
        s.brand!.slogan = 'Not preserved';
      });
      const changed = await apply(alice, 'plain').expect(200); // 6
      expect(changed.body.data.draftsReplaced).toBe(1);
      expect((await settingsOf(alice)).brand).toEqual(own);
    });

    it('still restores an older version exactly, brand settings included', async () => {
      const { id } = (await templatesOf(alice)).find(
        (x) => x.kind === 'theme_settings',
      )!;
      await edit(alice, (s) => {
        s.brand!.whatsappNumber = '+911111111111';
        delete s.brand!.favicon;
      });
      await alice.post('/store/theme/publish', {}).expect(200);

      // Version 1 was published on Atelier, with the unlisted key and no look.
      const versions = (
        await alice.get(`/store/templates/${id}/versions`).expect(200)
      ).body.data as { id: string; versionNumber: number }[];
      const first = versions.find((v) => v.versionNumber === 1)!;
      await alice
        .post(`/store/templates/${id}/rollback`, { versionId: first.id })
        .expect(200);

      const restored = { ...own, slogan: 'Not preserved' };
      expect((await settingsOf(alice)).brand).toEqual(restored);
      expect((await liveSettings()).brand).toEqual(restored);
    });

    it('adds nothing for a store without these settings, and never reads another store', async () => {
      const alices = await draftOf(alice);

      await apply(bob, 'atelier').expect(200); // 7
      await apply(bob, 'stride').expect(200); // 8
      expect(await settingsOf(bob)).toEqual(await themeSettingsOf('stride'));

      await edit(bob, (s) => {
        s.brand!.whatsappEnabled = false;
      });
      await apply(bob, 'plain').expect(200); // 9
      expect((await settingsOf(bob)).brand).toEqual({ whatsappEnabled: false });

      expect(await draftOf(alice)).toEqual(alices);
    });

    it('refuses the switch and writes nothing when a stored value is invalid', async () => {
      // The API would refuse this value, so it is planted directly: another organization's picture.
      const favicon = { path: `${w.tenantA}/store/favicon.png` };
      await t.db.asOwner((pg) =>
        pg.query(
          `update templates set draft = jsonb_set(draft, '{settings,brand,favicon}', $1::jsonb)
           where store_id = $2 and kind = 'theme_settings'`,
          [JSON.stringify(favicon), w.storeB],
        ),
      );
      const snapshot = async () => ({
        theme: (await bob.get('/store/theme').expect(200)).body.data,
        templates: (await templatesOf(bob)).map((x) => [x.id, x.revision]),
        settings: await draftOf(bob),
      });
      const before = await snapshot();

      const res = await apply(bob, 'maison').expect(400); // 10

      expect(res.body.error.code).toBe('TEMPLATE_DOCUMENT_INVALID');
      expect(Object.keys(res.body.error.details)).toEqual([
        'theme_settings.settings.brand.favicon',
      ]);
      // The pages are written before the settings: the whole switch must have rolled back.
      expect(await snapshot()).toEqual(before);
      expect(before.settings.document.settings.brand!.favicon).toEqual(favicon);
    });
  },
);
