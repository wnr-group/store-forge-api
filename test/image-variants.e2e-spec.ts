import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, createTestApp, type TestApp } from './support/app.js';
import { createTestDb, migrationsAvailable } from './support/pglite.js';
import { seedWorld, type World } from './support/world.js';

type Client = Awaited<ReturnType<typeof as>>;
type Target = {
  path: string;
  token: string;
  signedUrl: string;
  width?: number;
  variants?: { width: number; path: string }[];
};

/**
 * Responsive image variants end to end: upload links for a main file and its smaller widths, saving only complete
 * images, removing every width together, discarding partial uploads, and never touching another organization's files.
 * Storage is the in-memory fake: these tests cover the API's rules, the Storage calls are unit tested.
 */
describe.skipIf(!migrationsAvailable)('image variants (e2e)', () => {
  let t: TestApp;
  let w: World;
  let alice: Client;
  let bob: Client;
  let reader: Client;

  beforeAll(async () => {
    const db = await createTestDb();
    w = await seedWorld(db);
    t = await createTestApp(db);
    alice = await as(t, w.alice);
    bob = await as(t, w.bob);
    reader = await as(t, w.members.reader, w.tenantA);
  });
  afterAll(async () => {
    await t?.close();
    await t?.db.close();
  });

  const requestProductImage = async (client: Client, productId: string) =>
    (
      await client
        .post('/uploads/signed-urls', {
          scope: 'product',
          ownerId: productId,
          files: [
            {
              type: 'image/webp',
              size: 300_000,
              width: 1600,
              variants: [
                { width: 480, size: 30_000 },
                { width: 960, size: 90_000 },
              ],
            },
          ],
        })
        .expect(201)
    ).body.data[0] as Target;

  const uploadAll = (target: Target) => {
    t.storage.upload(target.path, 'image/webp');
    for (const v of target.variants ?? [])
      t.storage.upload(v.path, 'image/webp');
  };

  it('answers an old-style request exactly as before', async () => {
    const id = randomUUID();
    const res = await alice
      .post('/uploads/signed-urls', {
        scope: 'product',
        ownerId: id,
        files: [{ type: 'image/png', size: 1000 }],
      })
      .expect(201);
    expect(res.body.data).toEqual([
      {
        path: `${w.tenantA}/${id}/0.png`,
        token: 't0-image/png',
        signedUrl: `http://storage.test/${w.tenantA}/${id}/0.png`,
      },
    ]);
  });

  it("issues links for the main file and every variant inside the caller's own folder", async () => {
    const id = randomUUID();
    const target = await requestProductImage(alice, id);
    const folder = `${w.tenantA}/${id}`;
    expect(target.path).toMatch(
      new RegExp(`^${folder}/[0-9a-f-]{36}\\.r1600\\.webp$`),
    );
    const base = target.path.slice(folder.length + 1, folder.length + 37);
    expect(target.variants!.map((v) => v.path)).toEqual([
      `${folder}/${base}.r480.webp`,
      `${folder}/${base}.r960.webp`,
    ]);
    // Bob asks for the same product id: his links are in HIS organization's folder.
    const theirs = await requestProductImage(bob, id);
    for (const p of [theirs.path, ...theirs.variants!.map((v) => v.path)])
      expect(p.startsWith(`${w.tenantB}/${id}/`)).toBe(true);
  });

  it('validates the shape of a variant request and keeps the role check', async () => {
    const id = randomUUID();
    const send = (client: Client, file: object) =>
      client.post('/uploads/signed-urls', {
        scope: 'product',
        ownerId: id,
        files: [{ type: 'image/webp', size: 1000, ...file }],
      });
    await send(alice, { width: 1000 }).expect(400);
    await send(alice, {
      width: 960,
      variants: [{ width: 123, size: 1 }],
    }).expect(400);
    await send(alice, {
      width: 960,
      variants: [{ width: 480, size: 0 }],
    }).expect(400);
    await send(alice, { width: 960, variants: 'all' }).expect(400);
    await send(alice, {
      width: 2400,
      variants: [480, 960, 1600, 2400].map((v) => ({ width: v, size: 1 })),
    }).expect(400);
    await send(reader, { width: 480 }).expect(403);
  });

  it('saves an image only when every variant was uploaded, then removes all widths with the product', async () => {
    const id = randomUUID();
    const target = await requestProductImage(alice, id);
    // The main file arrived but the 480 variant did not.
    t.storage.upload(target.path, 'image/webp');
    t.storage.upload(target.variants![1].path, 'image/webp');
    const body = {
      id,
      name: 'Variant Tee',
      price: '5',
      images: [{ path: target.path }],
    };
    const missing = await alice.post('/products', body).expect(400);
    expect(missing.body.message).toMatch(/did not finish/);

    t.storage.upload(target.variants![0].path, 'image/webp');
    const ok = await alice.post('/products', body).expect(201);
    expect(ok.body.data.images[0]).toMatchObject({
      storagePath: target.path,
      mimeType: 'image/webp',
    });

    await alice.delete(`/products/${id}`).expect(200);
    for (const p of [target.path, ...target.variants!.map((v) => v.path)])
      expect(t.storage.removed).toContain(p);
  });

  it('lets the browser discard a partial upload, including the variants that did arrive', async () => {
    const id = randomUUID();
    const target = await requestProductImage(alice, id);
    t.storage.upload(target.path, 'image/webp');
    t.storage.upload(target.variants![0].path, 'image/webp');
    const res = await alice
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: id,
        paths: [target.path],
      })
      .expect(200);
    expect(res.body.data.discarded.sort()).toEqual(
      [target.path, ...target.variants!.map((v) => v.path)].sort(),
    );
    expect(t.storage.objects.has(target.path)).toBe(false);
    expect(t.storage.objects.has(target.variants![0].path)).toBe(false);
  });

  it('never discards a saved image or any variant it needs', async () => {
    const id = randomUUID();
    const target = await requestProductImage(alice, id);
    uploadAll(target);
    await alice
      .post('/products', {
        id,
        name: 'Kept Tee',
        price: '5',
        images: [{ path: target.path }],
      })
      .expect(201);
    const all = [target.path, ...target.variants!.map((v) => v.path)];
    const res = await alice
      .post('/uploads/discard', { scope: 'product', ownerId: id, paths: all })
      .expect(200);
    expect(res.body.data.discarded).toEqual([]);
    for (const p of all) expect(t.storage.objects.has(p)).toBe(true);
  });

  it('discards legacy single files the old way and refuses paths outside the scope folder', async () => {
    const id = randomUUID();
    const legacy = `${w.tenantA}/${id}/${randomUUID()}.png`;
    t.storage.upload(legacy);
    const res = await alice
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: id,
        paths: [legacy],
      })
      .expect(200);
    expect(res.body.data.discarded).toEqual([legacy]);

    // Another organization's file, another product's folder, or a nested path: refused before anything is touched.
    const foreign = `${w.tenantB}/${id}/${randomUUID()}.r960.webp`;
    t.storage.upload(foreign, 'image/webp');
    await alice
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: id,
        paths: [foreign],
      })
      .expect(400);
    await bob
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: id,
        paths: [`${w.tenantA}/${id}/x.png`],
      })
      .expect(400);
    await alice
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: randomUUID(),
        paths: [`${w.tenantA}/${id}/x.png`],
      })
      .expect(400);
    await alice
      .post('/uploads/discard', {
        scope: 'store',
        paths: [`${w.tenantA}/store/a/b.png`],
      })
      .expect(400);
    expect(t.storage.objects.has(foreign)).toBe(true);
    await alice
      .post('/uploads/discard', { scope: 'product', paths: [legacy] })
      .expect(400);
    await alice
      .post('/uploads/discard', { scope: 'product', ownerId: id, paths: [] })
      .expect(400);
    await reader
      .post('/uploads/discard', {
        scope: 'product',
        ownerId: id,
        paths: [legacy],
      })
      .expect(403);
  });
});
