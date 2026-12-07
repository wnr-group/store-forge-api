import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Marketplace: a dense multi-vendor market look with a Jakarta headline font and 8px corners. Grid accents use the secondary.
 * The market header draws the accent (deal links, search button) over the primary, so the accent must stand out against it.
 * - Bazaar Blue: cool market white, deep blue and teal with an orange deal accent.
 * - Emerald Hub: pale mint, emerald and amber, for a trusted trading floor.
 * - Sunset Bazaar: warm cream, burnt orange and violet with a peach accent.
 */
const accents = { hero: 'secondary', grid: 'secondary' } as const;

export const marketplacePresets: ThemePresetDefinition[] = [
  definePreset('marketplace', accents, {
    key: 'bazaar-blue',
    name: 'Bazaar Blue',
    description:
      'Cool market white, deep blue and teal with an orange deal accent. Clear and confident for large catalogues.',
    sortOrder: 1,
    colors: {
      primary: '#0b3d91',
      secondary: '#0e7c86',
      background: '#f4f7fb',
      text: '#0f1b2d',
      accent: '#ff9355',
      muted: '#5a6b85',
      border: '#d5deeb',
    },
    typography: {
      headingFont: 'plus-jakarta-sans',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.5,
      baseSize: 15,
    },
    layout: { pageWidth: 1560, gridGap: 12 },
    radius: 8,
    bands: {
      announce: ['#0e7c86', '#ffffff'],
      footer: ['#0b1f44', '#d5e0f4'],
      promo: ['#0e7c86', '#ffffff'],
    },
  }),
  definePreset('marketplace', accents, {
    key: 'emerald-hub',
    name: 'Emerald Hub',
    description:
      'Pale mint, deep emerald and an amber promotion. Trusted and calm for grocery, wholesale and local trade.',
    sortOrder: 2,
    colors: {
      primary: '#065f46',
      secondary: '#b45309',
      background: '#f3f8f5',
      text: '#10231b',
      accent: '#fcd34d',
      muted: '#5b7266',
      border: '#d3e4da',
    },
    typography: {
      headingFont: 'plus-jakarta-sans',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.5,
      baseSize: 15,
    },
    layout: { pageWidth: 1560, gridGap: 12 },
    radius: 6,
    bands: {
      announce: ['#065f46', '#ffffff'],
      footer: ['#0a2a20', '#d6ebe0'],
      promo: ['#b45309', '#ffffff'],
    },
  }),
  definePreset('marketplace', accents, {
    key: 'sunset-bazaar',
    name: 'Sunset Bazaar',
    description:
      'Warm cream, burnt orange and violet with a peach accent. Energetic and friendly for craft and lifestyle markets.',
    sortOrder: 3,
    colors: {
      primary: '#9a3412',
      secondary: '#6b3fa0',
      background: '#fff8f2',
      text: '#2a160c',
      accent: '#ffd8a8',
      muted: '#7a6455',
      border: '#f0dccb',
    },
    typography: {
      headingFont: 'plus-jakarta-sans',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.5,
      baseSize: 15,
    },
    layout: { pageWidth: 1560, gridGap: 12 },
    radius: 10,
    bands: {
      announce: ['#9a3412', '#ffffff'],
      footer: ['#2a160c', '#f6e4d3'],
      promo: ['#6b3fa0', '#ffffff'],
    },
  }),
];
