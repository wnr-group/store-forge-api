import type { SectionColorRule } from '../../../database/schema/theme-presets.js';
import { atelierPresets } from './atelier-presets.js';
import { freshlyPresets } from './freshly-presets.js';
import { havenPresets } from './haven-presets.js';
import { lumierePresets } from './lumiere-presets.js';
import { maisonPresets } from './maison-presets.js';
import { marketplacePresets } from './marketplace-presets.js';
import { plainPresets } from './plain-presets.js';
import { stridePresets } from './stride-presets.js';
import { voltagePresets } from './voltage-presets.js';

/**
 * A preset is a look for one catalogue theme: design tokens only (a subset of the theme_settings groups) plus explicit
 * colours for the section settings the theme hard-codes. It never carries layout, sections, copy or pictures, so applying
 * one cannot change a theme's structure or a store's content.
 *
 * To improve a published preset, do NOT edit it in place: copy it, raise `version`, and run `npm run db:seed:themes`.
 * Seeding inserts a version once and never rewrites it, so stores that already applied the old one are unaffected.
 */
export interface ThemePresetDefinition {
  /** Stable identifier inside the theme: lowercase letters, digits and dashes. */
  key: string;
  name: string;
  description: string;
  version: number;
  sortOrder: number;
  tokens: Record<string, Record<string, unknown>>;
  /**
   * Explicit colours for the section settings the theme hard-codes (footer, announcement bar, bands). Applied to a store's
   * drafts only where the value is still one the theme or a preset wrote. Leave empty when the theme hard-codes none.
   */
  sectionColors?: SectionColorRule[];
}

/** Presets by theme slug. Every supported theme gets exactly three. */
export const PRESET_CATALOGUE: Record<string, ThemePresetDefinition[]> = {
  atelier: atelierPresets,
  voltage: voltagePresets,
  lumiere: lumierePresets,
  haven: havenPresets,
  freshly: freshlyPresets,
  plain: plainPresets,
  maison: maisonPresets,
  marketplace: marketplacePresets,
  stride: stridePresets,
};
