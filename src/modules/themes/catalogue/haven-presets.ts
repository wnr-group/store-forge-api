import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Haven: home and furniture, calm and airy, larger text and 4px corners.
 * The storefront picks this theme's layout (header, hero, collection layouts) from the button radius, so every preset keeps it. The hero rule uses the accent, grid lines the primary.
 * - Scandi Oak: pale oak, walnut brown and a deep teal accent.
 * - Coastal Calm: sea-glass white, harbour blue and a coral accent.
 * - Olive Grove: pale linen, olive green and a rust accent.
 */
const accents = { hero: 'accent', grid: 'primary' } as const;

export const havenPresets: ThemePresetDefinition[] = [
  definePreset('haven', accents, {
    key: 'scandi-oak',
    name: 'Scandi Oak',
    description:
      'Pale oak, walnut brown and a deep teal accent. Natural and understated for Nordic-style furniture.',
    sortOrder: 1,
    colors: {
      primary: '#6b4f3a',
      secondary: '#8c8478',
      background: '#faf8f5',
      text: '#2c2825',
      accent: '#3e6b78',
      muted: '#6f685e',
      border: '#e8e2d9',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.65,
      baseSize: 17,
    },
    layout: { pageWidth: 1360, gridGap: 32 },
    radius: 4,
    bands: {
      announce: ['#6b4f3a', '#faf8f5'],
      footer: ['#2c2825', '#efe9df'],
      soft: '#f0ebe2',
    },
  }),
  definePreset('haven', accents, {
    key: 'coastal-calm',
    name: 'Coastal Calm',
    description:
      'Sea-glass white, harbour blue and a coral accent. Light and fresh for coastal and summer homes.',
    sortOrder: 2,
    colors: {
      primary: '#2f5d7c',
      secondary: '#5f7a8c',
      background: '#f3f7f9',
      text: '#1d2b36',
      accent: '#bd4f36',
      muted: '#5b6f7d',
      border: '#dbe5ea',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.65,
      baseSize: 17,
    },
    layout: { pageWidth: 1360, gridGap: 32 },
    radius: 4,
    bands: {
      announce: ['#2f5d7c', '#f3f7f9'],
      footer: ['#1d2b36', '#e1ebf0'],
      soft: '#e6eff3',
    },
  }),
  definePreset('haven', accents, {
    key: 'olive-grove',
    name: 'Olive Grove',
    description:
      'Pale linen, olive green and a rust accent. Grounded and natural for gardens, ceramics and handmade homeware.',
    sortOrder: 3,
    colors: {
      primary: '#5b6236',
      secondary: '#86886f',
      background: '#f6f6ee',
      text: '#24261b',
      accent: '#a3472b',
      muted: '#66685a',
      border: '#e3e4d6',
    },
    typography: {
      headingFont: 'dm-sans',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.65,
      baseSize: 17,
    },
    layout: { pageWidth: 1360, gridGap: 32 },
    radius: 4,
    bands: {
      announce: ['#5b6236', '#f6f6ee'],
      footer: ['#24261b', '#ebecde'],
      soft: '#ecede0',
    },
  }),
];
