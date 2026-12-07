import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Theme presets (migration 0079): the GLOBAL, read-only-for-the-app look variations of a catalogue theme, written
 * by `npm run db:seed:themes`. A preset only holds design tokens (a subset of the theme_settings groups). Applying
 * one copies its tokens into the store's own theme_settings draft, so a store never shares mutable rows and a later
 * preset version cannot change an existing storefront.
 */
/** One section setting a preset colours: every `type` section of the theme document `doc` whose `key` is still unchanged. */
export interface SectionColorRule {
  doc:
    | 'index'
    | 'collection'
    | 'product'
    | 'group_header'
    | 'group_footer'
    | 'group_announcement';
  type: string;
  key: string;
  value: string;
}

export const PRESET_STATUSES = ['active', 'archived'] as const;
export type PresetStatus = (typeof PRESET_STATUSES)[number];

export const themePresets = pgTable(
  'theme_presets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    themeId: uuid('theme_id').notNull(),
    presetKey: text('preset_key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    tokens: jsonb('tokens')
      .$type<Record<string, Record<string, unknown>>>()
      .notNull(),
    /** Explicit colours for section settings a theme hard-codes; applied to a store's drafts only where the merchant has not changed them. */
    sectionColors: jsonb('section_colors')
      .$type<SectionColorRule[]>()
      .notNull()
      .default([]),
    previewImageUrl: text('preview_image_url'),
    version: integer('version').notNull().default(1),
    status: text('status', { enum: PRESET_STATUSES })
      .notNull()
      .default('active'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('theme_presets_theme_key_version_key').on(
      t.themeId,
      t.presetKey,
      t.version,
    ),
    index('theme_presets_theme_status_idx').on(
      t.themeId,
      t.status,
      t.sortOrder,
    ),
  ],
).enableRLS();

export type ThemePreset = typeof themePresets.$inferSelect;
