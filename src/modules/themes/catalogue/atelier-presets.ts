import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Atelier: editorial fashion with square corners and a gallery layout. Its hero rule and grid lines are drawn in the accent.
 * - Gallery White: pure white, black ink and one oxblood accent, like a gallery wall.
 * - Bone & Ink: warm bone paper, walnut brown and moss green, set in a serif.
 * - Noir Edit: a black editorial page with warm white type and a single brass accent.
 */
const accents = { hero: 'accent', grid: 'accent' } as const;

export const atelierPresets: ThemePresetDefinition[] = [
  definePreset('atelier', accents, {
    key: 'gallery-white',
    name: 'Gallery White',
    description:
      'Pure white, black ink and a single oxblood accent. Quiet and exact, like a gallery wall.',
    sortOrder: 1,
    colors: {
      primary: '#111111',
      secondary: '#5c5c5c',
      background: '#ffffff',
      text: '#111111',
      accent: '#7a1f2b',
      muted: '#6b6b6b',
      border: '#e5e5e5',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'dm-sans',
      headingWeight: 600,
      lineHeight: 1.6,
    },
    layout: { pageWidth: 1440, gridGap: 20 },
    radius: 0,
    bands: {
      announce: ['#111111', '#ffffff'],
      footer: ['#111111', '#f2f2f2'],
      promo: ['#7a1f2b', '#ffffff'],
    },
  }),
  definePreset('atelier', accents, {
    key: 'bone-and-ink',
    name: 'Bone & Ink',
    description:
      'Warm bone paper, walnut brown and moss green, with a serif voice. For considered, heritage fashion.',
    sortOrder: 2,
    colors: {
      primary: '#4a3524',
      secondary: '#7a6b58',
      background: '#efe8dc',
      text: '#1f1b16',
      accent: '#5d6b3a',
      muted: '#6f6254',
      border: '#dcd2c1',
    },
    typography: {
      headingFont: 'system-serif',
      bodyFont: 'dm-sans',
      headingWeight: 500,
      lineHeight: 1.7,
    },
    layout: { pageWidth: 1440, gridGap: 24 },
    radius: 0,
    bands: {
      announce: ['#4a3524', '#efe8dc'],
      footer: ['#2b2018', '#e6dccb'],
      promo: ['#5d6b3a', '#fbf6ee'],
    },
  }),
  definePreset('atelier', accents, {
    key: 'noir-edit',
    name: 'Noir Edit',
    description:
      'A black editorial page, warm white type and one brass accent. Made for evening and statement pieces.',
    sortOrder: 3,
    colors: {
      primary: '#f1eee8',
      secondary: '#a39d92',
      background: '#111214',
      text: '#f1eee8',
      accent: '#d6b36a',
      muted: '#9b958a',
      border: '#2a2c30',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'dm-sans',
      headingWeight: 600,
      lineHeight: 1.6,
    },
    layout: { pageWidth: 1440, gridGap: 20 },
    radius: 0,
    bands: {
      announce: ['#1b1c1f', '#f1eee8'],
      footer: ['#1b1c1f', '#d9d4c9'],
      promo: ['#d6b36a', '#111214'],
    },
  }),
];
