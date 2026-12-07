/**
 * Storage object paths (pure helpers, ported from lib/storage/paths.ts).
 * Layout inside the `products` bucket:
 *   {tenantId}/{productId}/{file}        product media
 *   {tenantId}/collections/{id}/{file}   collection images
 *   {tenantId}/categories/{id}/{file}    category images
 *   {tenantId}/store/{file}              store logo
 * The database CHECK constraints and the Storage policies enforce the same layout.
 */
export const PRODUCT_BUCKET = 'products';

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Videos are only allowed in the store folder (hero slides), never on products or collections. */
export const VIDEO_TYPES = ['video/mp4', 'video/webm'] as const;
export const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const MAX_IMAGES_PER_PRODUCT = 10;

export const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export const productFolder = (tenantId: string, productId: string) =>
  `${tenantId}/${productId}`;
export const collectionFolder = (tenantId: string, collectionId: string) =>
  `${tenantId}/collections/${collectionId}`;
export const categoryFolder = (tenantId: string, categoryId: string) =>
  `${tenantId}/categories/${categoryId}`;
export const storeFolder = (tenantId: string) => `${tenantId}/store`;

/** True when `path` is a direct child file of `folder` with no traversal tricks. */
export function isDirectChild(path: string, folder: string): boolean {
  if (!path.startsWith(`${folder}/`)) return false;
  const name = path.slice(folder.length + 1);
  return (
    name.length > 0 &&
    name.length <= 120 &&
    !name.includes('/') &&
    !name.includes('..') &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

export function newObjectName(mimeType: string): string | null {
  const ext = EXTENSIONS[mimeType];
  return ext ? `${crypto.randomUUID()}.${ext}` : null;
}

/**
 * Responsive image variants. The browser resizes an image before uploading it and stores one file per width class,
 * all next to each other in the same folder and sharing one random base name:
 *   {uuid}.r1600.webp   the MAIN file: the path that is saved and referenced, marked with the largest width class
 *   {uuid}.r960.webp    the smaller widths, derived from the main name (never stored or referenced anywhere)
 *   {uuid}.r480.webp
 * A width class is an upper bound: an `.r960` file is at most 960 pixels wide (a smaller original is never enlarged).
 * A main file always comes with EVERY smaller width class of the ladder, so its variants follow from its name alone and
 * nothing about them needs to be stored. Names without a width marker (every upload made before variants existed, and
 * every request that does not ask for variants) keep working exactly as before.
 */
export const VARIANT_WIDTHS = [480, 960, 1600, 2400] as const;
export type VariantWidth = (typeof VARIANT_WIDTHS)[number];

const VARIANT_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
const VARIANT_NAME =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.r(480|960|1600|2400)\.(jpg|png|webp)$/;

export const isVariantWidth = (width: unknown): width is VariantWidth =>
  (VARIANT_WIDTHS as readonly unknown[]).includes(width);

/** The width classes below `width`: exactly the variants a main file of that width class comes with. */
export const smallerVariantWidths = (width: VariantWidth): VariantWidth[] =>
  VARIANT_WIDTHS.filter((w) => w < width);

/** The MIME type a variant file name stands for, from its extension. */
export const variantMimeType = (ext: string): string | undefined =>
  Object.keys(VARIANT_EXTENSIONS).find((m) => VARIANT_EXTENSIONS[m] === ext);

/** The parts of a path whose file name carries a width marker; null for every other path (legacy names included). */
export function parseVariantPath(
  path: string,
): { folder: string; base: string; width: VariantWidth; ext: string } | null {
  const slash = path.lastIndexOf('/');
  if (slash <= 0) return null;
  const m = VARIANT_NAME.exec(path.slice(slash + 1));
  if (!m) return null;
  return {
    folder: path.slice(0, slash),
    base: m[1],
    width: Number(m[2]) as VariantWidth,
    ext: m[3],
  };
}

/** The smaller-width files a main path needs (in ascending width). Empty for a path without a width marker. */
export function requiredVariantPaths(path: string): string[] {
  const v = parseVariantPath(path);
  if (!v) return [];
  return smallerVariantWidths(v.width).map(
    (w) => `${v.folder}/${v.base}.r${w}.${v.ext}`,
  );
}

/**
 * Every path of the image a path belongs to: all width classes of the same base name and extension, including the
 * path itself. A path without a width marker is its own, single-file family.
 */
export function variantFamilyPaths(path: string): string[] {
  const v = parseVariantPath(path);
  if (!v) return [path];
  return VARIANT_WIDTHS.map((w) => `${v.folder}/${v.base}.r${w}.${v.ext}`);
}

/**
 * New object names for an image uploaded with variants: the main name with the `width` marker and one name per smaller
 * width class, all sharing a fresh random base. Null when the type cannot carry variants or the width is not a class.
 */
export function newVariantObjectNames(
  mimeType: string,
  width: number,
): { main: string; variants: { width: VariantWidth; name: string }[] } | null {
  const ext = VARIANT_EXTENSIONS[mimeType];
  if (!ext || !isVariantWidth(width)) return null;
  const base = crypto.randomUUID();
  return {
    main: `${base}.r${width}.${ext}`,
    variants: smallerVariantWidths(width).map((w) => ({
      width: w,
      name: `${base}.r${w}.${ext}`,
    })),
  };
}

/**
 * The platform logo lives in its own public bucket, `platform-assets`, as `logo/{file}`. Only super admins can write there
 * (Storage policies from migration 0068); anyone can read, like store images.
 */
export const PLATFORM_ASSETS_BUCKET = 'platform-assets';
export const LOGO_FOLDER = 'logo';
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export const platformAssetUrl = (supabaseUrl: string, path: string) =>
  `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/${PLATFORM_ASSETS_BUCKET}/${path
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
