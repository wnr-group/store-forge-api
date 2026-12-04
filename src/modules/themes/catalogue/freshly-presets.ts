import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Freshly: grocery and fresh food, dense and friendly, 12px corners and smaller type.
 * The storefront picks this theme's layout (header, hero, collection layouts) from the button radius, so every preset keeps it.
 * - Garden Fresh: crisp leaf green with a tomato-red promotion.
 * - Citrus Market: warm cream, orange and a deep green accent.
 * - Fresh Catch: sea teal with a peach accent, for fish and chilled food.
 */
const accents = { hero: 'primary', grid: 'primary' } as const;

export const freshlyPresets: ThemePresetDefinition[] = [
  definePreset('freshly', accents, {
    key: 'garden-fresh',
    name: 'Garden Fresh',
    description:
      'Crisp leaf green on clean white with a tomato-red promotion. Bright and trustworthy for fruit and vegetables.',
    sortOrder: 1,
    colors: {
      primary: '#2f7d32',
      secondary: '#6a8f3f',
      background: '#fbfdf9',
      text: '#14231a',
      accent: '#dc2626',
      muted: '#61786a',
      border: '#dcebdd',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.45,
      baseSize: 15,
    },
    layout: { pageWidth: 1280, gridGap: 16 },
    radius: 12,
    bands: {
      announce: ['#2f7d32', '#ffffff'],
      footer: ['#14231a', '#e8f3ea'],
      promo: ['#dc2626', '#ffffff'],
      soft: '#eef7ee',
    },
  }),
  definePreset('freshly', accents, {
    key: 'citrus-market',
    name: 'Citrus Market',
    description:
      'Warm cream, juicy orange and a deep green accent. Lively and appetising for bakeries and farm shops.',
    sortOrder: 2,
    colors: {
      primary: '#c2410c',
      secondary: '#8a5a1a',
      background: '#fffdf5',
      text: '#2a1d0c',
      accent: '#166534',
      muted: '#7a6a50',
      border: '#f1e7cf',
    },
    typography: {
      headingFont: 'plus-jakarta-sans',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.45,
      baseSize: 15,
    },
    layout: { pageWidth: 1280, gridGap: 16 },
    radius: 12,
    bands: {
      announce: ['#c2410c', '#ffffff'],
      footer: ['#2a1d0c', '#f6ecd4'],
      promo: ['#166534', '#ffffff'],
      soft: '#fdf3d9',
    },
  }),
  definePreset('freshly', accents, {
    key: 'fresh-catch',
    name: 'Fresh Catch',
    description:
      'Sea teal, cool white and a peach accent. Clean and chilled for fish, dairy and ready meals.',
    sortOrder: 3,
    colors: {
      primary: '#0e7490',
      secondary: '#4b7f8c',
      background: '#f3fafb',
      text: '#0f2a33',
      accent: '#fdba74',
      muted: '#53727c',
      border: '#d6eaee',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.45,
      baseSize: 15,
    },
    layout: { pageWidth: 1280, gridGap: 16 },
    radius: 12,
    bands: {
      announce: ['#0e7490', '#ffffff'],
      footer: ['#0f2a33', '#dff0f3'],
      promo: ['#fdba74', '#0f2a33'],
      soft: '#e4f3f6',
    },
  }),
];
