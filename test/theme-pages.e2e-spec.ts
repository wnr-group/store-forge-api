import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { syncThemeCatalogue } from '../src/modules/themes/catalogue/sync.js';
import { THEME_CATALOGUE } from '../src/modules/themes/catalogue/themes.js';
import { anonymous, as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Page = { order: string[]; sections: Record<string, unknown> };

/**
 * Every header and footer of every theme links to /about and /contact. The storefront shows those addresses from the PUBLISHED theme
 * settings (`settings.pages.about` and `.contact`) and answers "not found" when they are missing, so each theme, once applied and
 * published, must serve both pages through the public storefront endpoint.
 */
describe.skipIf(!migrationsAvailable)(
  'About and Contact pages of every theme (e2e)',
  () => {
    let t: TestApp;
    let w: World;
    let alice: Client;

    beforeAll(async () => {
      const db = await createTestDb();
      w = await seedWorld(db);
      await db.asOwner((pg) => syncThemeCatalogue(drizzle(pg) as never));
      t = await createTestApp(db);
      alice = await as(t, w.alice);
    });

    afterAll(async () => {
      await t?.close();
      await t?.db.close();
    });

    const published = async () =>
      (
        await anonymous(t)
          .get('/public/storefronts/alpha-shop/theme')
          .expect(200)
      ).body.data.theme as {
        settings: { pages?: { about?: Page; contact?: Page } };
      } | null;

    it.each(THEME_CATALOGUE.map((x) => x.slug))(
      '%s: a store that applies and publishes it serves both pages',
      async (slug) => {
        await alice.post('/store/theme', { themeSlug: slug }).expect(200);
        // Applied but not published: shoppers see nothing of it yet.
        await alice.post('/store/theme/publish', {}).expect(200);
        const theme = await published();
        for (const key of ['about', 'contact'] as const) {
          const doc = theme?.settings.pages?.[key];
          expect(doc, `${slug} ${key}`).toBeTruthy();
          expect(doc!.order.length, `${slug} ${key}`).toBeGreaterThanOrEqual(4);
          expect(Object.keys(doc!.sections).length).toBeGreaterThanOrEqual(4);
        }
      },
    );

    it('serves nothing before the first publish, so /about is a 404 until the theme is published', async () => {
      const bob = await as(t, w.bob);
      await bob.post('/store/theme', { themeSlug: 'freshly' }).expect(200);
      const res = await anonymous(t)
        .get('/public/storefronts/beta-shop/theme')
        .expect(200);
      expect(res.body.data.theme).toBeNull();
    });
  },
);
