import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * The template engine (migrations 0010-0016) and the Theme Store catalogue (0025).
 *
 * A `templates` row is one editable page layout of one store: a JSON `draft` plus the id of its latest published
 * version. `template_versions` is the immutable publish/rollback history. `themes` is the GLOBAL catalogue shared by
 * every tenant (read-only for the app role); `store_themes` records which theme a store applied.
 * Check constraints, composite foreign keys, triggers and RLS live in the SQL migrations.
 */
export const TEMPLATE_KINDS = [
  'index',
  'product',
  'collection',
  'theme_settings',
  'group_header',
  'group_footer',
  'group_announcement',
  'group_cart_drawer',
  'page',
] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const THEME_DOCUMENT_KINDS = [
  'index',
  'product',
  'collection',
  'theme_settings',
  'group_header',
  'group_footer',
  'group_announcement',
] as const;
export type ThemeDocumentKind = (typeof THEME_DOCUMENT_KINDS)[number];

/** Page kinds render a storefront page; the others are one-per-store shared documents. */
export const PAGE_TEMPLATE_KINDS = [
  'index',
  'product',
  'collection',
  'page',
] as const;

export const THEME_INDUSTRIES = [
  'fashion',
  'electronics',
  'beauty',
  'home',
  'grocery',
  'general',
] as const;
export type ThemeIndustry = (typeof THEME_INDUSTRIES)[number];

export const THEME_STATUSES = ['draft', 'published', 'archived'] as const;

export const templates = pgTable(
  'templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    storeId: uuid('store_id').notNull(),
    kind: text('kind', { enum: TEMPLATE_KINDS }).notNull(),
    name: text('name').notNull(),
    pageSlug: text('page_slug'),
    status: text('status', { enum: ['active', 'archived'] })
      .notNull()
      .default('active'),
    isDefault: boolean('is_default').notNull().default(false),
    draft: jsonb('draft').$type<Record<string, unknown>>().notNull(),
    /** Bumped by a trigger whenever `draft` changes: the token for optimistic concurrency. */
    revision: integer('revision').notNull().default(1),
    publishedVersionId: uuid('published_version_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('templates_store_kind_status_idx').on(
      t.tenantId,
      t.storeId,
      t.kind,
      t.status,
    ),
  ],
).enableRLS();

export const templateVersions = pgTable(
  'template_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    storeId: uuid('store_id').notNull(),
    templateId: uuid('template_id').notNull(),
    /** Assigned by a trigger (strictly increasing per template). */
    versionNumber: integer('version_number').notNull(),
    document: jsonb('document').$type<Record<string, unknown>>().notNull(),
    source: text('source', {
      enum: ['publish', 'rollback', 'migration'],
    }).notNull(),
    rolledBackFrom: uuid('rolled_back_from'),
    /** Set by a trigger from the signed-in user. */
    publishedBy: uuid('published_by'),
    label: text('label'),
    publishedAt: timestamp('published_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('template_versions_template_idx').on(
      t.templateId,
      sql`${t.versionNumber} DESC NULLS LAST`,
    ),
  ],
).enableRLS();

export const themes = pgTable(
  'themes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    industry: text('industry', { enum: THEME_INDUSTRIES }).notNull(),
    version: integer('version').notNull().default(1),
    previewImage: text('preview_image'),
    status: text('status', { enum: THEME_STATUSES })
      .notNull()
      .default('published'),
    /** `{ <template kind>: <template document> }`. */
    documents: jsonb('documents')
      .$type<Partial<Record<TemplateKind, Record<string, unknown>>>>()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index('themes_status_industry_idx').on(t.status, t.industry)],
).enableRLS();

export const storeThemes = pgTable(
  'store_themes',
  {
    storeId: uuid('store_id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    themeId: uuid('theme_id').notNull(),
    themeVersion: integer('theme_version').notNull(),
    /** Preset last applied to the draft (migration 0079); cleared when a theme is applied. */
    selectedPresetId: uuid('selected_preset_id'),
    selectedPresetVersion: integer('selected_preset_version'),
    appliedBy: uuid('applied_by'),
    appliedAt: timestamp('applied_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('store_themes_tenant_idx').on(t.tenantId),
    index('store_themes_theme_idx').on(t.themeId),
  ],
).enableRLS();

export type Template = typeof templates.$inferSelect;
export type TemplateVersion = typeof templateVersions.$inferSelect;
export type Theme = typeof themes.$inferSelect;
export type StoreTheme = typeof storeThemes.$inferSelect;

/**
 * Theme version history, migration 0090. A release is an immutable snapshot of the whole live theme at one publish: its manifest
 * lists the live version of every page and shared part (pointing at the insert-only `template_versions`), the applied theme and a
 * copy of every product's published design settings. Insert-only; numbers and the publisher are set by a trigger.
 */
export const THEME_RELEASE_SOURCES = [
  'publish',
  'restore',
  'migration',
] as const;
export type ThemeReleaseSource = (typeof THEME_RELEASE_SOURCES)[number];

export type ThemeReleaseManifest = {
  schemaVersion: 1;
  /** Every active page and shared part, by template id, with the version that was live. */
  templates: Record<
    string,
    {
      kind: string;
      name: string;
      isDefault: boolean;
      versionId: string;
      versionNumber: number;
    }
  >;
  theme?: {
    themeId: string;
    themeVersion: number;
    presetId: string | null;
    presetVersion: number | null;
  } | null;
  /** Published design settings of customized products, by product id (kept for the record; restoring them is not offered yet). */
  presentations?: Record<string, Record<string, unknown>>;
  presentationsTruncated?: boolean;
};

export const themeReleases = pgTable(
  'theme_releases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    storeId: uuid('store_id').notNull(),
    /** Assigned by a trigger (strictly increasing per store). */
    releaseNumber: integer('release_number').notNull(),
    source: text('source', { enum: THEME_RELEASE_SOURCES }).notNull(),
    restoredFrom: uuid('restored_from'),
    label: text('label'),
    manifest: jsonb('manifest').$type<ThemeReleaseManifest>().notNull(),
    /** Set by a trigger from the signed-in user. */
    publishedBy: uuid('published_by'),
    publishedAt: timestamp('published_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('theme_releases_store_number_idx').on(
      t.storeId,
      sql`${t.releaseNumber} DESC`,
    ),
  ],
).enableRLS();

/** The draft a restore replaced, kept so unpublished work is never lost. Insert-only. */
export const themeDraftBackups = pgTable('theme_draft_backups', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  storeId: uuid('store_id').notNull(),
  templateId: uuid('template_id').notNull(),
  document: jsonb('document').$type<Record<string, unknown>>().notNull(),
  revision: integer('revision').notNull(),
  reason: text('reason', { enum: ['restore'] }).notNull(),
  releaseId: uuid('release_id'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

/** Which release the store's current draft was restored from, until the next theme publish. One row per store. */
export const themePendingRestores = pgTable('theme_pending_restores', {
  storeId: uuid('store_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  releaseId: uuid('release_id').notNull(),
  restoredBy: uuid('restored_by'),
  restoredAt: timestamp('restored_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

export type ThemeRelease = typeof themeReleases.$inferSelect;
