import { and, eq, lt, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { themes } from '../../../database/schema/templates.js';
import { themePresets } from '../../../database/schema/theme-presets.js';
import { PRESET_CATALOGUE, type ThemePresetDefinition } from './presets.js';
import { THEME_CATALOGUE } from './themes.js';

/**
 * Writes the code-defined catalogue into the `themes` table (insert or update by slug), then its presets.
 *
 * Run it with the privileged owner connection: the API's own role cannot write to `themes` or `theme_presets`. To change
 * a theme, edit its definition, raise its `version`, and run `npm run db:seed:themes`. Stores that already applied the
 * theme keep their own copy of the documents; only stores that apply it afterwards get the new version.
 *
 * Presets are insert-only: a (theme, key, version) row is written once and never rewritten, so re-running the seed
 * creates no duplicates, and a published preset cannot change under a store. A newer version of a key archives the
 * older ones (they stay readable). Stores are never touched: their design lives in their own templates.
 */
export async function syncThemeCatalogue(
  db: PostgresJsDatabase<Record<string, unknown>>,
  /** Injectable for tests only. */
  presetCatalogue: Record<string, ThemePresetDefinition[]> = PRESET_CATALOGUE,
): Promise<{ slug: string; version: number }[]> {
  const written: { slug: string; version: number }[] = [];
  for (const theme of THEME_CATALOGUE) {
    const [row] = await db
      .insert(themes)
      .values({
        slug: theme.slug,
        name: theme.name,
        description: theme.description,
        industry: theme.industry,
        version: theme.version,
        previewImage: theme.previewImage,
        status: 'published',
        documents: theme.documents as never,
      })
      .onConflictDoUpdate({
        target: themes.slug,
        set: {
          name: theme.name,
          description: theme.description,
          industry: theme.industry,
          version: theme.version,
          previewImage: theme.previewImage,
          status: 'published',
          documents: theme.documents as never,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: themes.id });
    written.push({ slug: theme.slug, version: theme.version });

    for (const preset of presetCatalogue[theme.slug] ?? []) {
      await db
        .insert(themePresets)
        .values({
          themeId: row!.id,
          presetKey: preset.key,
          name: preset.name,
          description: preset.description,
          tokens: preset.tokens,
          sectionColors: preset.sectionColors ?? [],
          version: preset.version,
          sortOrder: preset.sortOrder,
          status: 'active',
        })
        .onConflictDoNothing({
          target: [
            themePresets.themeId,
            themePresets.presetKey,
            themePresets.version,
          ],
        });
      await db
        .update(themePresets)
        .set({ status: 'archived', updatedAt: sql`now()` })
        .where(
          and(
            eq(themePresets.themeId, row!.id),
            eq(themePresets.presetKey, preset.key),
            lt(themePresets.version, preset.version),
            eq(themePresets.status, 'active'),
          ),
        );
    }
  }
  return written;
}
