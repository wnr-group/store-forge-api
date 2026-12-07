import type { AuthUser } from '../../common/interfaces/request-context.js';
import { invalid } from '../../common/app.exception.js';
import { isDirectChild, productFolder } from './storage-paths.js';
import { StorageReferencesService } from './storage-references.service.js';

const T = '11111111-1111-4111-8111-111111111111';
const OTHER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const P = '22222222-2222-4222-8222-222222222222';
const folder = productFolder(T, P);
const B = 'abcdef01-2345-4678-89ab-cdef01234567';
const C = '0bcdef01-2345-4678-89ab-cdef01234567';
const user = { id: 'u1', token: 'tok' } as AuthUser;

const fam = (base: string, ext = 'webp') => ({
  w480: `${folder}/${base}.r480.${ext}`,
  w960: `${folder}/${base}.r960.${ext}`,
  w1600: `${folder}/${base}.r1600.${ext}`,
  w2400: `${folder}/${base}.r2400.${ext}`,
});

/** Storage fake: objects with their types; records every removal and verification. */
class FakeStorage {
  readonly objects = new Map<string, string>();
  readonly removed: string[] = [];
  readonly verified: string[][] = [];
  put(...paths: string[]) {
    for (const p of paths)
      this.objects.set(
        p,
        p.endsWith('.png')
          ? 'image/png'
          : p.endsWith('.jpg')
            ? 'image/jpeg'
            : 'image/webp',
      );
  }
  async verifyObjects(_token: string, f: string, paths: string[]) {
    this.verified.push(paths);
    return paths.map((path) => {
      if (!isDirectChild(path, f))
        throw invalid('An uploaded image has an invalid path.');
      const mimeType = this.objects.get(path);
      if (!mimeType)
        throw invalid(
          'An image upload did not finish. Please upload it again.',
        );
      return { path, mimeType, sizeBytes: 10 };
    });
  }
  async removeObjects(_token: string, paths: string[]) {
    this.removed.push(...paths);
  }
}

/** The service with its two database touch points replaced: locks are recorded and references come from a set. */
class TestReferences extends StorageReferencesService {
  readonly locked: string[][] = [];
  readonly checked: string[][] = [];
  referenced = new Set<string>();
  constructor(readonly fake: FakeStorage) {
    const db = {
      withUser: (_id: string, fn: (tx: unknown) => unknown) => fn({}),
    };
    super(db as never, fake as never);
  }
  override async lockStoragePaths(
    _tx: unknown,
    paths: Array<string | null | undefined>,
  ) {
    this.locked.push(paths.filter((p): p is string => !!p));
  }
  override async findReferencedPaths(
    _tx: unknown,
    tenantId: string,
    paths: string[],
  ) {
    this.checked.push(paths);
    return new Set(
      paths.filter(
        (p) => p.startsWith(`${tenantId}/`) && this.referenced.has(p),
      ),
    );
  }
}

const setup = () => {
  const storage = new FakeStorage();
  return { storage, refs: new TestReferences(storage) };
};

describe('StorageReferencesService.removeUnreferencedObjects', () => {
  it('removes a legacy file exactly as before: only that path, only when unreferenced', async () => {
    const { refs, storage } = setup();
    const legacy = `${folder}/${B}.png`;
    const kept = `${folder}/${C}.png`;
    refs.referenced.add(kept);
    expect(
      await refs.removeUnreferencedObjects(user, T, [legacy, kept]),
    ).toEqual([legacy]);
    expect(storage.removed).toEqual([legacy]);
    expect(refs.checked).toEqual([[legacy, kept]]);
  });

  it('removes an unreferenced main file together with all of its smaller variants', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    await refs.removeUnreferencedObjects(user, T, [f.w1600]);
    expect(storage.removed.sort()).toEqual([f.w1600, f.w480, f.w960].sort());
    // The whole family is locked and checked, so a concurrent writer of any width is serialized with this removal.
    expect(refs.locked[0].sort()).toEqual(Object.values(f).sort());
    expect(refs.checked[0].sort()).toEqual(Object.values(f).sort());
  });

  it('never removes a referenced main file or any variant it needs', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    refs.referenced.add(f.w1600);
    expect(
      await refs.removeUnreferencedObjects(user, T, [f.w1600, f.w960, f.w480]),
    ).toEqual([]);
    expect(storage.removed).toEqual([]);
  });

  it('keeps a variant that a referenced larger file of the same image still needs', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    refs.referenced.add(f.w2400);
    // Asking to discard the (wrongly saved, now unlinked) 960 main must not break the referenced 2400 image.
    await refs.removeUnreferencedObjects(user, T, [f.w960]);
    expect(storage.removed).toEqual([]);
  });

  it('keeps a variant path that something references directly, while removing the rest of the image', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    refs.referenced.add(f.w480);
    await refs.removeUnreferencedObjects(user, T, [f.w1600]);
    expect(storage.removed.sort()).toEqual([f.w1600, f.w960].sort());
  });

  it('touches only the image asked for, never another image in the same folder', async () => {
    const { refs, storage } = setup();
    const b = fam(B);
    await refs.removeUnreferencedObjects(user, T, [b.w960]);
    expect(storage.removed.sort()).toEqual([b.w480, b.w960].sort());
    expect(storage.removed.some((p) => p.includes(C))).toBe(false);
    expect(refs.checked[0].every((p) => p.includes(B))).toBe(true);
  });

  it("ignores paths outside the caller's tenant, with or without variant markers", async () => {
    const { refs, storage } = setup();
    const foreign = `${OTHER}/${P}/${B}.r1600.webp`;
    expect(
      await refs.removeUnreferencedObjects(user, T, [
        foreign,
        `${OTHER}/${P}/x.png`,
        `${T}/../x.png`,
      ]),
    ).toEqual([]);
    expect(storage.removed).toEqual([]);
    expect(refs.locked).toEqual([]);
  });
});

describe('StorageReferencesService.verifyObjectsUnderLock', () => {
  const tx = {} as never;

  it('verifies legacy paths exactly as before', async () => {
    const { refs, storage } = setup();
    const legacy = `${folder}/${B}.png`;
    storage.put(legacy);
    const out = await refs.verifyObjectsUnderLock(tx, 'tok', folder, [legacy]);
    expect(out).toEqual([
      { path: legacy, mimeType: 'image/png', sizeBytes: 10 },
    ]);
    expect(storage.verified).toEqual([[legacy]]);
    expect(refs.locked).toEqual([[legacy]]);
  });

  it('also requires and locks every smaller variant of a main file, but returns only the requested paths', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    storage.put(f.w1600, f.w960, f.w480);
    const out = await refs.verifyObjectsUnderLock(tx, 'tok', folder, [f.w1600]);
    expect(out).toEqual([
      { path: f.w1600, mimeType: 'image/webp', sizeBytes: 10 },
    ]);
    expect(storage.verified).toEqual([[f.w1600, f.w480, f.w960]]);
    expect(refs.locked).toEqual([[f.w1600, f.w480, f.w960]]);
  });

  it('refuses to save a main file whose variant upload failed', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    storage.put(f.w1600, f.w960); // the 480 upload never finished
    await expect(
      refs.verifyObjectsUnderLock(tx, 'tok', folder, [f.w1600]),
    ).rejects.toThrow(/did not finish/);
  });

  it('refuses a variant-named file whose stored type does not match its name', async () => {
    const { refs, storage } = setup();
    const f = fam(B);
    storage.put(f.w960);
    storage.objects.set(f.w480, 'image/png');
    await expect(
      refs.verifyObjectsUnderLock(tx, 'tok', folder, [f.w960]),
    ).rejects.toThrow(/not the type its name says/);
  });

  it('handles several images, mixing legacy and variant paths, and keeps the order of the request', async () => {
    const { refs, storage } = setup();
    const b = fam(B);
    const c = fam(C, 'jpg');
    const legacy = `${folder}/legacy.png`;
    storage.put(b.w960, b.w480, c.w480, legacy);
    const out = await refs.verifyObjectsUnderLock(tx, 'tok', folder, [
      b.w960,
      legacy,
      c.w480,
    ]);
    expect(out.map((o) => o.path)).toEqual([b.w960, legacy, c.w480]);
  });
});
