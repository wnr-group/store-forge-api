import {
  categoryFolder,
  collectionFolder,
  isDirectChild,
  isVariantWidth,
  newObjectName,
  newVariantObjectNames,
  parseVariantPath,
  productFolder,
  requiredVariantPaths,
  smallerVariantWidths,
  storeFolder,
  VARIANT_WIDTHS,
  variantFamilyPaths,
  variantMimeType,
} from './storage-paths.js';

const T = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';

describe('storage paths', () => {
  it('builds the folder layout the Storage policies and CHECK constraints expect', () => {
    expect(productFolder(T, P)).toBe(`${T}/${P}`);
    expect(collectionFolder(T, P)).toBe(`${T}/collections/${P}`);
    expect(categoryFolder(T, P)).toBe(`${T}/categories/${P}`);
    expect(storeFolder(T)).toBe(`${T}/store`);
  });

  it('accepts only direct children of the expected folder', () => {
    const folder = productFolder(T, P);
    expect(isDirectChild(`${folder}/a1b2.png`, folder)).toBe(true);
    for (const bad of [
      `${folder}/`,
      `${folder}/sub/a.png`,
      `${folder}/../other/a.png`,
      `${folder}/..%2Fa.png`,
      `${folder}/a b.png`,
      `${T}/other-product/a.png`,
      `${folder}x/a.png`,
      `${folder}/${'x'.repeat(121)}`,
      'a.png',
    ])
      expect(isDirectChild(bad, folder), bad).toBe(false);
  });

  it("does not let one organization name another organization's folder", () => {
    const other = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    expect(isDirectChild(`${other}/store/a.png`, storeFolder(T))).toBe(false);
  });

  it('generates random object names only for allowed image types', () => {
    expect(newObjectName('image/png')).toMatch(/^[0-9a-f-]{36}\.png$/);
    expect(newObjectName('image/jpeg')).toMatch(/\.jpg$/);
    expect(newObjectName('image/webp')).toMatch(/\.webp$/);
    expect(newObjectName('video/mp4')).toMatch(/\.mp4$/);
    expect(newObjectName('video/webm')).toMatch(/\.webm$/);
    expect(newObjectName('image/gif')).toBeNull();
    expect(newObjectName('text/html')).toBeNull();
    expect(newObjectName('image/png')).not.toBe(newObjectName('image/png'));
  });
});

describe('responsive image variant names', () => {
  const folder = productFolder(T, P);
  const B = 'abcdef01-2345-4678-89ab-cdef01234567';

  it('knows the agreed width classes only', () => {
    expect(VARIANT_WIDTHS).toEqual([480, 960, 1600, 2400]);
    for (const w of VARIANT_WIDTHS) expect(isVariantWidth(w)).toBe(true);
    for (const w of [0, 100, 479, 481, 1000, 1920, 3840, '960', null, 960.5])
      expect(isVariantWidth(w), String(w)).toBe(false);
    expect(smallerVariantWidths(480)).toEqual([]);
    expect(smallerVariantWidths(960)).toEqual([480]);
    expect(smallerVariantWidths(1600)).toEqual([480, 960]);
    expect(smallerVariantWidths(2400)).toEqual([480, 960, 1600]);
  });

  it('parses only well-formed variant names', () => {
    expect(parseVariantPath(`${folder}/${B}.r1600.webp`)).toEqual({
      folder,
      base: B,
      width: 1600,
      ext: 'webp',
    });
    expect(parseVariantPath(`${folder}/${B}.r480.jpg`)?.width).toBe(480);
    expect(parseVariantPath(`${folder}/${B}.r2400.png`)?.ext).toBe('png');
    for (const bad of [
      `${folder}/${B}.webp`, // legacy name: no marker
      `${folder}/${B}.r1000.webp`, // not a width class
      `${folder}/${B}.r3840.webp`,
      `${folder}/${B}.r1600.gif`, // not an image type that can have variants
      `${folder}/${B}.r1600.mp4`,
      `${folder}/${B.toUpperCase()}.r1600.webp`,
      `${folder}/x${B}.r1600.webp`,
      `${folder}/${B}.r1600.webp.png`,
      `${folder}/${B}.R1600.webp`,
      `${folder}/../${B}.r1600.webp/..`,
      `${B}.r1600.webp`, // no folder
      `${folder}/0.png`,
    ])
      expect(parseVariantPath(bad), bad).toBeNull();
  });

  it('derives the required variants and the whole family from a main path', () => {
    expect(requiredVariantPaths(`${folder}/${B}.r1600.webp`)).toEqual([
      `${folder}/${B}.r480.webp`,
      `${folder}/${B}.r960.webp`,
    ]);
    expect(requiredVariantPaths(`${folder}/${B}.r480.jpg`)).toEqual([]);
    expect(variantFamilyPaths(`${folder}/${B}.r960.png`)).toEqual([
      `${folder}/${B}.r480.png`,
      `${folder}/${B}.r960.png`,
      `${folder}/${B}.r1600.png`,
      `${folder}/${B}.r2400.png`,
    ]);
  });

  it('treats paths without a width marker exactly as before', () => {
    const legacy = `${folder}/${B}.png`;
    expect(requiredVariantPaths(legacy)).toEqual([]);
    expect(variantFamilyPaths(legacy)).toEqual([legacy]);
  });

  it('generates fresh variant names that stay direct children of the folder', () => {
    const names = newVariantObjectNames('image/webp', 1600)!;
    expect(names.main).toMatch(/^[0-9a-f-]{36}\.r1600\.webp$/);
    expect(names.variants.map((v) => v.width)).toEqual([480, 960]);
    const base = names.main.slice(0, 36);
    for (const v of names.variants)
      expect(v.name).toBe(`${base}.r${v.width}.webp`);
    for (const n of [names.main, ...names.variants.map((v) => v.name)])
      expect(isDirectChild(`${folder}/${n}`, folder)).toBe(true);
    expect(requiredVariantPaths(`${folder}/${names.main}`)).toEqual(
      names.variants.map((v) => `${folder}/${v.name}`),
    );
    expect(newVariantObjectNames('image/jpeg', 480)).toMatchObject({
      variants: [],
    });
    expect(newVariantObjectNames('image/png', 2400)?.main).toMatch(
      /\.r2400\.png$/,
    );
    expect(newVariantObjectNames('video/mp4', 960)).toBeNull();
    expect(newVariantObjectNames('image/gif', 960)).toBeNull();
    expect(newVariantObjectNames('image/webp', 1000)).toBeNull();
    expect(newVariantObjectNames('image/webp', 960)!.main).not.toBe(
      newVariantObjectNames('image/webp', 960)!.main,
    );
  });

  it('maps variant extensions back to their MIME type', () => {
    expect(variantMimeType('webp')).toBe('image/webp');
    expect(variantMimeType('jpg')).toBe('image/jpeg');
    expect(variantMimeType('png')).toBe('image/png');
    expect(variantMimeType('mp4')).toBeUndefined();
  });
});
