import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  AppException,
  forbidden,
  invalid,
} from '../../common/app.exception.js';
import type { AppConfig } from '../../config/configuration.js';
import {
  IMAGE_MAX_BYTES,
  IMAGE_TYPES,
  isDirectChild,
  newObjectName,
  LOGO_FOLDER,
  LOGO_MAX_BYTES,
  PLATFORM_ASSETS_BUCKET,
  PRODUCT_BUCKET,
  isVariantWidth,
  newVariantObjectNames,
  smallerVariantWidths,
  VIDEO_MAX_BYTES,
  VIDEO_TYPES,
} from './storage-paths.js';

export type UploadTarget = { path: string; token: string; signedUrl: string };
/** One signed link for a smaller-width file of an image uploaded with variants. */
export type VariantUploadTarget = UploadTarget & { width: number };
/**
 * The links for one requested file. `width` and `variants` are present only when the request asked for variants;
 * an old-style request gets exactly `{ path, token, signedUrl }`, as before.
 */
export type FileUploadTarget = UploadTarget & {
  width?: number;
  variants?: VariantUploadTarget[];
};
export type VerifiedObject = {
  path: string;
  mimeType: string;
  sizeBytes: number;
};
type FileMeta = { type: string; size: number };
/** A requested upload. `width` and `variants` are optional: without them the file is named and handled as before. */
export type UploadFileMeta = FileMeta & {
  width?: number;
  variants?: { width: number; size: number }[];
};

/**
 * Supabase Storage on behalf of the CALLER. Every call forwards the caller's own access token, so the Storage
 * policies from migration drizzle/0006 (tenant membership by path) stay the authority; the service-role key is
 * never used here. Callers must ALSO have checked the tenant permission: this is defence in depth, not a replacement.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  protected clientFor(token: string): SupabaseClient {
    const { url, anonKey } = this.config.get('supabase', { infer: true });
    return createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
  }

  async createUploadTargets(
    token: string,
    folder: string,
    files: UploadFileMeta[],
    /** True only for the store folder: hero slides may be MP4 or WebM videos there. */
    allowVideo = false,
  ): Promise<FileUploadTarget[]> {
    for (const f of files) {
      const isVideo = (VIDEO_TYPES as readonly string[]).includes(f.type);
      if (isVideo) {
        if (!allowVideo)
          throw invalid('Videos can only be uploaded for the store itself.');
        if (f.size <= 0 || f.size > VIDEO_MAX_BYTES)
          throw invalid('Each video must be 50 MB or smaller.');
        if (f.width !== undefined || f.variants !== undefined)
          throw invalid('Videos cannot have image variants.');
        continue;
      }
      if (!(IMAGE_TYPES as readonly string[]).includes(f.type))
        throw invalid(
          allowVideo
            ? 'Only JPEG, PNG and WebP images or MP4 and WebM videos are allowed.'
            : 'Only JPEG, PNG and WebP images are allowed.',
        );
      if (f.size <= 0 || f.size > IMAGE_MAX_BYTES)
        throw invalid('Each image must be 5 MB or smaller.');
      this.assertVariantRequest(f);
    }
    const bucket = this.clientFor(token).storage.from(PRODUCT_BUCKET);
    const sign = async (path: string): Promise<UploadTarget> => {
      const { data, error } = await bucket.createSignedUploadUrl(path);
      if (error || !data) {
        this.logger.error(`createSignedUploadUrl failed: ${error?.message}`);
        throw forbidden('You are not allowed to upload here.');
      }
      return { path, token: data.token, signedUrl: data.signedUrl };
    };
    const targets: FileUploadTarget[] = [];
    for (const f of files) {
      if (f.width === undefined) {
        const name = newObjectName(f.type);
        if (!name) throw invalid('Unsupported image type.');
        targets.push(await sign(`${folder}/${name}`));
        continue;
      }
      // Every name is generated here from the validated width class; no part of it comes from the client.
      const names = newVariantObjectNames(f.type, f.width);
      if (!names) throw invalid('Unsupported image type.');
      const main = await sign(`${folder}/${names.main}`);
      const variants: VariantUploadTarget[] = [];
      for (const v of names.variants)
        variants.push({
          width: v.width,
          ...(await sign(`${folder}/${v.name}`)),
        });
      targets.push({ ...main, width: f.width, variants });
    }
    return targets;
  }

  /**
   * An image asking for variants names its width class and sends one entry for EVERY smaller width class of the
   * ladder (no more, no fewer, no repeats), each within the image size limit. The files themselves are made by the
   * browser; this only decides which names may be signed.
   */
  private assertVariantRequest(f: UploadFileMeta): void {
    if (f.width === undefined) {
      if (f.variants !== undefined)
        throw invalid('Send the image width class together with its variants.');
      return;
    }
    if (!isVariantWidth(f.width))
      throw invalid('The image width class must be 480, 960, 1600 or 2400.');
    const expected = smallerVariantWidths(f.width);
    const sent = (f.variants ?? []).map((v) => v.width).sort((a, b) => a - b);
    if (
      sent.length !== expected.length ||
      sent.some((w, i) => w !== expected[i])
    )
      throw invalid(
        expected.length === 0
          ? 'An image of width class 480 has no smaller variants.'
          : `An image of width class ${f.width} needs exactly one variant for each of the widths ${expected.join(', ')}.`,
      );
    for (const v of f.variants ?? [])
      if (!Number.isInteger(v.size) || v.size <= 0 || v.size > IMAGE_MAX_BYTES)
        throw invalid('Each image variant must be 5 MB or smaller.');
  }

  /**
   * Confirms each path is a direct child of `folder` AND really exists in the bucket, taking type and size from
   * Storage (never from the client). Each file is looked up by its own name rather than by listing the folder: a
   * plain listing returns at most 1000 entries, and a folder that holds image variants fills up several times faster.
   */
  async verifyObjects(
    token: string,
    folder: string,
    paths: string[],
  ): Promise<VerifiedObject[]> {
    if (paths.length === 0) return [];
    for (const p of paths)
      if (!isDirectChild(p, folder))
        throw invalid('An uploaded image has an invalid path.');
    const bucket = this.clientFor(token).storage.from(PRODUCT_BUCKET);
    const found = await Promise.all(
      paths.map((path) =>
        this.findObject(bucket, folder, path.slice(folder.length + 1)),
      ),
    );
    return paths.map((path, i) => {
      const meta = found[i];
      if (!meta)
        throw invalid(
          'An image upload did not finish. Please upload it again.',
        );
      if (
        !(IMAGE_TYPES as readonly string[]).includes(meta.mimeType) ||
        meta.sizeBytes > IMAGE_MAX_BYTES
      )
        throw invalid('An uploaded image is not an allowed type or size.');
      return { path, ...meta };
    });
  }

  /**
   * Which of these stored paths (`<folder>/<file>`) are not in the bucket. Best effort, for a warning only: at most 60 paths are
   * looked at, and a lookup that fails counts as "present", so storage trouble never blocks the caller or shows a false alarm.
   */
  async findMissing(token: string, paths: string[]): Promise<string[]> {
    const bucket = this.clientFor(token).storage.from(PRODUCT_BUCKET);
    const missing: string[] = [];
    for (const path of [...new Set(paths)].slice(0, 60)) {
      const cut = path.lastIndexOf('/');
      if (cut <= 0 || cut === path.length - 1) continue;
      try {
        if (
          !(await this.findObject(
            bucket,
            path.slice(0, cut),
            path.slice(cut + 1),
          ))
        )
          missing.push(path);
      } catch {
        // Could not check: do not warn.
      }
    }
    return missing;
  }

  /** Type and size of the object `name` directly inside `folder`, or null when it is missing or incomplete. */
  private async findObject(
    bucket: ReturnType<SupabaseClient['storage']['from']>,
    folder: string,
    name: string,
  ): Promise<{ mimeType: string; sizeBytes: number } | null> {
    const { data, error } = await bucket.list(folder, {
      limit: 100,
      search: name,
    });
    if (error) {
      this.logger.error(`storage list failed: ${error.message}`);
      throw new AppException(
        'UNKNOWN',
        'Could not verify the uploaded images. Please try again.',
      );
    }
    // `search` matches by prefix; only the exact name counts.
    const obj = (data ?? []).find((o) => o.name === name);
    const meta = obj?.metadata as { mimetype?: string; size?: number } | null;
    if (!obj || !meta?.mimetype || !meta.size) return null;
    return { mimeType: meta.mimetype, sizeBytes: meta.size };
  }

  /** One signed upload link for an exact, already validated object path (Studio media chooses its own file name). */
  async createUploadTargetAt(
    token: string,
    path: string,
  ): Promise<UploadTarget> {
    const { data, error } = await this.clientFor(token)
      .storage.from(PRODUCT_BUCKET)
      .createSignedUploadUrl(path);
    if (error || !data) {
      this.logger.error(`createSignedUploadUrl failed: ${error?.message}`);
      throw forbidden('You are not allowed to upload here.');
    }
    return { path, token: data.token, signedUrl: data.signedUrl };
  }

  /**
   * Like verifyObjects for ONE file, but asks Storage for that name only: a tenant folder can hold more than the
   * 1000 entries a plain listing returns (every product has its own sub-folder there).
   */
  async verifyChildObject(
    token: string,
    folder: string,
    path: string,
  ): Promise<VerifiedObject> {
    if (!isDirectChild(path, folder))
      throw invalid('An uploaded image has an invalid path.');
    const name = path.slice(folder.length + 1);
    const { data, error } = await this.clientFor(token)
      .storage.from(PRODUCT_BUCKET)
      .list(folder, { limit: 100, search: name });
    if (error) {
      this.logger.error(`storage list failed: ${error.message}`);
      throw new AppException(
        'UNKNOWN',
        'Could not verify the uploaded image. Please try again.',
      );
    }
    const obj = (data ?? []).find((o) => o.name === name);
    const meta = obj?.metadata as { mimetype?: string; size?: number } | null;
    if (!obj || !meta?.mimetype || !meta.size)
      throw invalid('The image upload did not finish. Please upload it again.');
    if (
      !(IMAGE_TYPES as readonly string[]).includes(meta.mimetype) ||
      meta.size > IMAGE_MAX_BYTES
    )
      throw invalid('The uploaded image is not an allowed type or size.');
    return { path, mimeType: meta.mimetype, sizeBytes: meta.size };
  }

  /** One signed upload link for a new platform logo file. The Storage policy lets only super admins write there. */
  async createLogoUploadTarget(
    token: string,
    file: FileMeta,
  ): Promise<UploadTarget> {
    if (!(IMAGE_TYPES as readonly string[]).includes(file.type))
      throw invalid('The logo must be a JPEG, PNG or WebP image.');
    if (file.size <= 0 || file.size > LOGO_MAX_BYTES)
      throw invalid('The logo must be 2 MB or smaller.');
    const name = newObjectName(file.type);
    if (!name) throw invalid('Unsupported image type.');
    const path = `${LOGO_FOLDER}/${name}`;
    const { data, error } = await this.clientFor(token)
      .storage.from(PLATFORM_ASSETS_BUCKET)
      .createSignedUploadUrl(path);
    if (error || !data) {
      this.logger.error(`createSignedUploadUrl failed: ${error?.message}`);
      throw forbidden('You are not allowed to upload here.');
    }
    return { path, token: data.token, signedUrl: data.signedUrl };
  }

  /** Confirms the logo file really exists in Storage and is an allowed type and size, taking both from Storage, never the client. */
  async verifyLogo(token: string, path: string): Promise<void> {
    if (!isDirectChild(path, LOGO_FOLDER))
      throw invalid('The uploaded logo has an invalid path.');
    const name = path.slice(LOGO_FOLDER.length + 1);
    const { data, error } = await this.clientFor(token)
      .storage.from(PLATFORM_ASSETS_BUCKET)
      .list(LOGO_FOLDER, { limit: 100, search: name });
    if (error) {
      this.logger.error(`storage list failed: ${error.message}`);
      throw new AppException(
        'UNKNOWN',
        'Could not verify the uploaded logo. Please try again.',
      );
    }
    const obj = (data ?? []).find((o) => o.name === name);
    const meta = obj?.metadata as { mimetype?: string; size?: number } | null;
    if (!obj || !meta?.mimetype || !meta.size)
      throw invalid('The logo upload did not finish. Please upload it again.');
    if (
      !(IMAGE_TYPES as readonly string[]).includes(meta.mimetype) ||
      meta.size > LOGO_MAX_BYTES
    )
      throw invalid('The uploaded logo is not an allowed type or size.');
  }

  /** Best-effort removal of an old logo file; a failure leaves an unreferenced file, never a dangling reference. */
  async removeLogoFile(token: string, path: string): Promise<void> {
    try {
      const { error } = await this.clientFor(token)
        .storage.from(PLATFORM_ASSETS_BUCKET)
        .remove([path]);
      if (error) this.logger.error(`logo remove failed: ${error.message}`);
    } catch (e) {
      this.logger.error(
        `logo remove threw: ${e instanceof Error ? e.message : 'unknown'}`,
      );
    }
  }

  /** Best-effort removal; a failure leaves an unreferenced object, never a dangling DB reference. */
  async removeObjects(token: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    try {
      const { error } = await this.clientFor(token)
        .storage.from(PRODUCT_BUCKET)
        .remove(paths);
      if (error) this.logger.error(`storage remove failed: ${error.message}`);
    } catch (e) {
      this.logger.error(
        `storage remove threw: ${e instanceof Error ? e.message : 'unknown'}`,
      );
    }
  }

  /**
   * Removes EVERY object under `{tenantId}/` when an organization is deleted. Storage lists one folder level at a
   * time, so this walks the folders. Runs with the caller's own token: the Platform Admin storage policies allow it.
   * Best effort like removeObjects.
   */
  async removeTenantObjects(token: string, tenantId: string): Promise<void> {
    try {
      const bucket = this.clientFor(token).storage.from(PRODUCT_BUCKET);
      const files: string[] = [];
      const walk = async (prefix: string, depth: number): Promise<void> => {
        if (depth > 4) return;
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await bucket.list(prefix, {
            limit: 1000,
            offset,
          });
          if (error) throw error;
          for (const entry of data ?? []) {
            // Folders come back without an id; files have one.
            if (entry.id) files.push(`${prefix}/${entry.name}`);
            else await walk(`${prefix}/${entry.name}`, depth + 1);
          }
          if (!data || data.length < 1000) break;
        }
      };
      await walk(tenantId, 0);
      for (let i = 0; i < files.length; i += 100) {
        const { error } = await bucket.remove(files.slice(i, i + 100));
        if (error)
          this.logger.error(`remove tenant objects failed: ${error.message}`);
      }
    } catch (e) {
      this.logger.error(
        `remove tenant objects threw: ${e instanceof Error ? e.message : 'unknown'}`,
      );
    }
  }
}
