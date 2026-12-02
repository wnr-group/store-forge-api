import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Maison: a boutique look with a Cormorant serif, Jost body and pill buttons. Grid lines use the primary.
 * - Ivory Noir: ivory paper, black ink and a bronze accent.
 * - Rose Gold: blush ivory, burgundy and rose gold.
 * - Midnight Boutique: midnight navy, royal blue and a champagne accent. The boutique hero card is drawn in the primary with white text, so the primary stays a mid-dark blue.
 */
const accents = { hero: 'primary', grid: 'primary' } as const;

export const maisonPresets: ThemePresetDefinition[] = [
  definePreset('maison', accents, {
    key: 'ivory-noir',
    name: 'Ivory Noir',
    description:
      'Ivory paper, black ink and a bronze accent. Timeless and refined for fashion and fine accessories.',
    sortOrder: 1,
    colors: {
      primary: '#1c1a17',
      secondary: '#efe9de',
      background: '#fbf9f5',
      text: '#1c1a17',
      accent: '#8a6d3b',
      muted: '#6c675f',
      border: '#e7e1d6',
    },
    typography: {
      headingFont: 'cormorant-garamond',
      bodyFont: 'jost',
      headingWeight: 500,
      lineHeight: 1.6,
      baseSize: 15,
    },
    layout: { pageWidth: 1536, gridGap: 24 },
    radius: 50,
    bands: {
      announce: ['#1c1a17', '#e7e1d6'],
      footer: ['#1c1a17', '#fbf9f5'],
      promo: ['#e7dcc6', '#1c1a17'],
      soft: '#f1ece2',
    },
  }),
  definePreset('maison', accents, {
    key: 'rose-gold',
    name: 'Rose Gold',
    description:
      'Blush ivory, deep burgundy and rose gold. Romantic and elegant for jewellery, gifts and lingerie.',
    sortOrder: 2,
    colors: {
      primary: '#7a3b3f',
      secondary: '#f5e6e1',
      background: '#fbf3f0',
      text: '#3a2523',
      accent: '#d9a38f',
      muted: '#7d625f',
      border: '#efdcd6',
    },
    typography: {
      headingFont: 'cormorant-garamond',
      bodyFont: 'jost',
      headingWeight: 500,
      lineHeight: 1.6,
      baseSize: 15,
    },
    layout: { pageWidth: 1536, gridGap: 24 },
    radius: 30,
    bands: {
      announce: ['#7a3b3f', '#fbf3f0'],
      footer: ['#3a2523', '#f5e6e1'],
      promo: ['#f0d3c9', '#3a2523'],
      soft: '#f6e7e2',
    },
  }),
  definePreset('maison', accents, {
    key: 'midnight-boutique',
    name: 'Midnight Boutique',
    description:
      'Midnight navy, royal blue and a champagne accent. Dramatic and luxurious for evening wear and fine gifts.',
    sortOrder: 3,
    colors: {
      primary: '#5a74b8',
      secondary: '#1d2a44',
      background: '#0f1626',
      text: '#f3efe6',
      accent: '#e9d8b0',
      muted: '#a3a9b8',
      border: '#26314a',
    },
    typography: {
      headingFont: 'cormorant-garamond',
      bodyFont: 'jost',
      headingWeight: 500,
      lineHeight: 1.6,
      baseSize: 15,
    },
    layout: { pageWidth: 1536, gridGap: 24 },
    radius: 50,
    bands: {
      announce: ['#1d2a44', '#f3efe6'],
      footer: ['#0a101d', '#cfd3dc'],
      promo: ['#5a74b8', '#ffffff'],
      soft: '#16213a',
    },
  }),
];
