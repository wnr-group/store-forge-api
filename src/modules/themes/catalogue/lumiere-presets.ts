import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Lumiere: beauty and skincare, soft serif headings and pill buttons. Its hero artwork is a fixed pale picture, so every
 * Lumiere preset keeps a light page: headline text is drawn in the page text colour and would vanish on a dark one.
 * - Blush Peony: blush white, peony pink and a champagne accent.
 * - Orchid Bloom: pale orchid, deep orchid purple and a cerulean accent.
 * - Sage Spa: pale sage, spa green and a berry accent.
 */
const accents = { hero: 'primary', grid: 'primary' } as const;

export const lumierePresets: ThemePresetDefinition[] = [
  definePreset('lumiere', accents, {
    key: 'blush-peony',
    name: 'Blush Peony',
    description:
      'Blush white, peony pink and a champagne accent. Warm and feminine for skincare and fragrance.',
    sortOrder: 1,
    colors: {
      primary: '#be3a63',
      secondary: '#8a5a6b',
      background: '#fff5f7',
      text: '#3b1f2b',
      accent: '#d9b45f',
      muted: '#765b65',
      border: '#f5dce3',
    },
    typography: {
      headingFont: 'system-serif',
      bodyFont: 'inter',
      headingWeight: 400,
      lineHeight: 1.7,
    },
    layout: { pageWidth: 1280, gridGap: 28 },
    radius: 50,
    bands: {
      announce: ['#f8dce4', '#3b1f2b'],
      footer: ['#3b1f2b', '#fbe9ee'],
      promo: ['#be3a63', '#ffffff'],
    },
  }),
  definePreset('lumiere', accents, {
    key: 'orchid-bloom',
    name: 'Orchid Bloom',
    description:
      'Pale orchid, deep orchid purple and a cerulean accent. Rich and modern for premium and colour cosmetics.',
    sortOrder: 2,
    colors: {
      primary: '#8e3b9e',
      secondary: '#86628f',
      background: '#fbf5fd',
      text: '#2f1b36',
      accent: '#1f6f8b',
      muted: '#7a6482',
      border: '#efdff4',
    },
    typography: {
      headingFont: 'system-serif',
      bodyFont: 'inter',
      headingWeight: 400,
      lineHeight: 1.7,
    },
    layout: { pageWidth: 1280, gridGap: 28 },
    radius: 50,
    bands: {
      announce: ['#f1e1f5', '#2f1b36'],
      footer: ['#2f1b36', '#f3e4f7'],
      promo: ['#8e3b9e', '#ffffff'],
    },
  }),
  definePreset('lumiere', accents, {
    key: 'sage-spa',
    name: 'Sage Spa',
    description:
      'Pale sage, spa green and a berry accent. Natural and clean for wellness and botanical care.',
    sortOrder: 3,
    colors: {
      primary: '#4f7a64',
      secondary: '#7a8f84',
      background: '#f4f7f2',
      text: '#1f2d26',
      accent: '#a14a76',
      muted: '#5f7268',
      border: '#dfe8e0',
    },
    typography: {
      headingFont: 'system-serif',
      bodyFont: 'inter',
      headingWeight: 400,
      lineHeight: 1.7,
    },
    layout: { pageWidth: 1280, gridGap: 28 },
    radius: 28,
    bands: {
      announce: ['#e3ede6', '#1f2d26'],
      footer: ['#1f2d26', '#e3ede6'],
      promo: ['#4f7a64', '#ffffff'],
    },
  }),
];
