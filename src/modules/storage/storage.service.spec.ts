import type { SupabaseClient } from '@supabase/supabase-js';
import {
  IMAGE_MAX_BYTES,
  isDirectChild,
  productFolder,
  requiredVariantPaths,
  storeFolder,
} from './storage-paths.js';
import { StorageService } from './storage.service.js';

const T = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const folder = productFolder(T, P);

/** In-memory stand-in for one Supabase Storage bucket: signed upload links and folder listings with prefix search. */
class FakeBucket {
  readonly signed: string[] = [];
  readonly listCalls: { folder: string; search?: string }[] = [];
  readonly objects = new Map<string, { mimetype: string; size: number }>();
  /** Fail the n-th signing call (1-based), to simulate Storage refusing a link halfway through a request. */
  failSignAt: number | null = null;

  async createSignedUploadUrl(path: string) {
    this.signed.push(path);
    if (this.failSignAt === this.signed.length)
      return { data: null, error: { message: 'boom' } };
    return {
      data: { token: `tok:${path}`, signedUrl: `https://signed.test/${path}` },
      error: null,
    };
  }

  async list(prefix: string, options: { limit: number; search?: string }) {
    this.listCalls.push({ folder: prefix, search: options.search });
    const entries = [...this.objects.entries()]
      .filter(
        ([p]) =>
          p.startsWith(`${prefix}/`) &&
          !p.slice(prefix.length + 1).includes('/'),
      )
      .map(([p, metadata]) => ({
        name: p.slice(prefix.length + 1),
        id: p,
        metadata,
      }))
      .filter((o) => !options.search || o.name.startsWith(options.search))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { data: entries.slice(0, options.limit), error: null };
  }
}

class TestStorageService extends StorageService {
  constructor(readonly bucket: FakeBucket) {
    super({} as never);
  }
  protected override clientFor(): SupabaseClient {
    return {
      storage: { from: () => this.bucket },
    } as unknown as SupabaseClient;
  }
}

const setup = () => {
  const bucket = new FakeBucket();
  return { bucket, storage: new TestStorageService(bucket) };
};

describe('StorageService.createUploadTargets', () => {
  it('keeps the exact old request and response shape when no variants are asked for', async () => {
    const { storage, bucket } = setup();
    const targets = await storage.createUploadTargets('tok', folder, [
      { type: 'image/png', size: 1000 },
      { type: 'image/webp', size: 2000 },
    ]);
    expect(targets).toHaveLength(2);
    expect(Object.keys(targets[0]).sort()).toEqual([
      'path',
      'signedUrl',
      'token',
    ]);
    expect(targets[0].path).toMatch(
      new RegExp(`^${folder}/[0-9a-f-]{36}\\.png$`),
    );
    expect(targets[1].path).toMatch(/\.webp$/);
    expect(bucket.signed).toEqual(targets.map((t) => t.path));
  });

  it('signs the main file and every smaller variant under one generated base name', async () => {
    const { storage, bucket } = setup();
    const [target] = await storage.createUploadTargets('tok', folder, [
      {
        type: 'image/webp',
        size: 300_000,
        width: 1600,
        variants: [
          { width: 960, size: 90_000 },
          { width: 480, size: 30_000 },
        ],
      },
    ]);
    expect(target.path).toMatch(
      new RegExp(`^${folder}/[0-9a-f-]{36}\\.r1600\\.webp$`),
    );
    expect(target.width).toBe(1600);
    expect(target.token).toBe(`tok:${target.path}`);
    expect(target.variants!.map((v) => v.width)).toEqual([480, 960]);
    // The variant paths are exactly the ones derived from the main path, so saving can find them again.
    expect(target.variants!.map((v) => v.path)).toEqual(
      requiredVariantPaths(target.path),
    );
    for (const v of target.variants!) {
      expect(isDirectChild(v.path, folder)).toBe(true);
      expect(v.signedUrl).toBe(`https://signed.test/${v.path}`);
    }
    expect(bucket.signed).toEqual([
      target.path,
      ...target.variants!.map((v) => v.path),
    ]);
  });

  it('accepts width class 480 without variants and mixes old and new files in one request', async () => {
    const { storage } = setup();
    const [small, plain] = await storage.createUploadTargets(
      'tok',
      storeFolder(T),
      [
        { type: 'image/png', size: 5000, width: 480, variants: [] },
        { type: 'image/jpeg', size: 5000 },
      ],
    );
    expect(small.path).toMatch(/\.r480\.png$/);
    expect(small.variants).toEqual([]);
    expect(plain.path).toMatch(/^[^.]+\/[0-9a-f-]{36}\.jpg$/);
    expect(plain.variants).toBeUndefined();
  });

  it.each([
    [{ width: 1000, variants: [] }, /480, 960, 1600 or 2400/],
    [{ width: 3840, variants: [] }, /480, 960, 1600 or 2400/],
    [{ width: 1600 }, /exactly one variant for each of the widths 480, 960/],
    [
      { width: 1600, variants: [{ width: 480, size: 1 }] },
      /exactly one variant/,
    ],
    [
      {
        width: 1600,
        variants: [
          { width: 480, size: 1 },
          { width: 480, size: 1 },
        ],
      },
      /exactly one variant/,
    ],
    [
      {
        width: 1600,
        variants: [
          { width: 480, size: 1 },
          { width: 960, size: 1 },
          { width: 2400, size: 1 },
        ],
      },
      /exactly one variant/,
    ],
    [
      { width: 960, variants: [{ width: 1600, size: 1 }] },
      /exactly one variant/,
    ],
    [
      { width: 480, variants: [{ width: 480, size: 1 }] },
      /no smaller variants/,
    ],
    [
      { variants: [{ width: 480, size: 1 }] },
      /width class together with its variants/,
    ],
    [
      { width: 960, variants: [{ width: 480, size: 0 }] },
      /variant must be 5 MB or smaller/,
    ],
    [
      { width: 960, variants: [{ width: 480, size: IMAGE_MAX_BYTES + 1 }] },
      /variant must be 5 MB or smaller/,
    ],
  ])('refuses an invalid variant request %j', async (extra, message) => {
    const { storage, bucket } = setup();
    await expect(
      storage.createUploadTargets('tok', folder, [
        { type: 'image/webp', size: 1000, ...extra },
      ]),
    ).rejects.toThrow(message);
    expect(bucket.signed).toEqual([]);
  });

  it('refuses variants on videos and keeps the old image and video rules', async () => {
    const { storage } = setup();
    await expect(
      storage.createUploadTargets(
        'tok',
        storeFolder(T),
        [
          {
            type: 'video/mp4',
            size: 1000,
            width: 960,
            variants: [{ width: 480, size: 1 }],
          },
        ],
        true,
      ),
    ).rejects.toThrow(/Videos cannot have image variants/);
    await expect(
      storage.createUploadTargets('tok', folder, [
        { type: 'image/gif', size: 10 },
      ]),
    ).rejects.toThrow(/Only JPEG, PNG and WebP/);
    await expect(
      storage.createUploadTargets('tok', folder, [
        { type: 'image/png', size: IMAGE_MAX_BYTES + 1, width: 480 },
      ]),
    ).rejects.toThrow(/5 MB or smaller/);
    const [video] = await storage.createUploadTargets(
      'tok',
      storeFolder(T),
      [{ type: 'video/mp4', size: 1000 }],
      true,
    );
    expect(video.path).toMatch(/\.mp4$/);
  });

  it('fails the whole request when Storage refuses a variant link, so no partial set is handed out', async () => {
    const { storage, bucket } = setup();
    bucket.failSignAt = 3;
    await expect(
      storage.createUploadTargets('tok', folder, [
        {
          type: 'image/webp',
          size: 1000,
          width: 1600,
          variants: [
            { width: 480, size: 1 },
            { width: 960, size: 1 },
          ],
        },
      ]),
    ).rejects.toThrow(/not allowed to upload here/);
  });
});

describe('StorageService.verifyObjects', () => {
  it('finds each file by its own name, even in a folder holding more than 1000 objects', async () => {
    const { storage, bucket } = setup();
    for (let i = 0; i < 1500; i++)
      bucket.objects.set(`${folder}/${String(i).padStart(4, '0')}.png`, {
        mimetype: 'image/png',
        size: 10,
      });
    const late = `${folder}/1499.png`;
    const verified = await storage.verifyObjects('tok', folder, [
      late,
      `${folder}/0000.png`,
    ]);
    expect(verified).toEqual([
      { path: late, mimeType: 'image/png', sizeBytes: 10 },
      { path: `${folder}/0000.png`, mimeType: 'image/png', sizeBytes: 10 },
    ]);
    expect(bucket.listCalls).toEqual([
      { folder, search: '1499.png' },
      { folder, search: '0000.png' },
    ]);
  });

  it('accepts only the exact name, not another file that merely starts with it', async () => {
    const { storage, bucket } = setup();
    bucket.objects.set(`${folder}/a.png.bak`, {
      mimetype: 'image/png',
      size: 10,
    });
    await expect(
      storage.verifyObjects('tok', folder, [`${folder}/a.png`]),
    ).rejects.toThrow(/did not finish/);
  });

  it('keeps the path, type and size checks', async () => {
    const { storage, bucket } = setup();
    bucket.objects.set(`${folder}/big.png`, {
      mimetype: 'image/png',
      size: IMAGE_MAX_BYTES + 1,
    });
    bucket.objects.set(`${folder}/v.mp4`, { mimetype: 'video/mp4', size: 10 });
    await expect(
      storage.verifyObjects('tok', folder, [`${folder}/big.png`]),
    ).rejects.toThrow(/not an allowed type or size/);
    await expect(
      storage.verifyObjects('tok', folder, [`${folder}/v.mp4`]),
    ).rejects.toThrow(/not an allowed type or size/);
    const otherTenant = `ffffffff-ffff-4fff-8fff-ffffffffffff/${P}/x.png`;
    await expect(
      storage.verifyObjects('tok', folder, [otherTenant]),
    ).rejects.toThrow(/invalid path/);
    await expect(
      storage.verifyObjects('tok', folder, [`${folder}/sub/x.png`]),
    ).rejects.toThrow(/invalid path/);
    expect(bucket.listCalls).toEqual([
      { folder, search: 'big.png' },
      { folder, search: 'v.mp4' },
    ]);
    expect(await storage.verifyObjects('tok', folder, [])).toEqual([]);
  });
});
