import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Plain: a neutral, content-first theme for any kind of store, narrow page and 6px corners.
 * - Ink Violet: a pale lavender page, deep ink violet and a teal accent.
 * - Blueprint: cool paper white, deep blue and an emerald accent.
 * - Garnet: soft blush white, garnet red and a cobalt accent.
 */
const accents = { hero: 'primary', grid: 'primary' } as const;

export const plainPresets: ThemePresetDefinition[] = [
  definePreset('plain', accents, {
    key: 'ink-violet',
    name: 'Ink Violet',
    description:
      'A pale lavender page, deep ink violet and a teal accent. Distinctive and calm for design-led catalogues.',
    sortOrder: 1,
    colors: {
      primary: '#3b2f63',
      secondary: '#6a6290',
      background: '#f6f5fb',
      text: '#1c1830',
      accent: '#0f766e',
      muted: '#605a80',
      border: '#e1def0',
    },
    typography: {
      headingFont: 'inter',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.5,
    },
    layout: { pageWidth: 1200, gridGap: 24 },
    radius: 6,
    bands: {
      announce: ['#3b2f63', '#f6f5fb'],
      footer: ['#e9e6f5', '#1c1830'],
      soft: '#ece9f6',
    },
  }),
  definePreset('plain', accents, {
    key: 'blueprint',
    name: 'Blueprint',
    description:
      'Cool paper white, deep blue and an emerald accent. Clear and dependable for services and B2B catalogues.',
    sortOrder: 2,
    colors: {
      primary: '#1e40af',
      secondary: '#475d8a',
      background: '#f4f8fd',
      text: '#0c1a2e',
      accent: '#047857',
      muted: '#566a85',
      border: '#d9e3f1',
    },
    typography: {
      headingFont: 'inter',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.5,
    },
    layout: { pageWidth: 1200, gridGap: 24 },
    radius: 6,
    bands: {
      announce: ['#1e40af', '#ffffff'],
      footer: ['#0c1a2e', '#dbe6f6'],
      soft: '#e9f0fa',
    },
  }),
  definePreset('plain', accents, {
    key: 'garnet',
    name: 'Garnet',
    description:
      'Soft blush white, garnet red and a cobalt accent. Confident and warm for gifts, books and independent brands.',
    sortOrder: 3,
    colors: {
      primary: '#7f1d1d',
      secondary: '#7c5a5a',
      background: '#fcf8f7',
      text: '#261414',
      accent: '#1d4ed8',
      muted: '#765c5c',
      border: '#efe0de',
    },
    typography: {
      headingFont: 'dm-sans',
      bodyFont: 'inter',
      headingWeight: 600,
      lineHeight: 1.55,
    },
    layout: { pageWidth: 1200, gridGap: 24 },
    radius: 8,
    bands: {
      announce: ['#7f1d1d', '#fcf8f7'],
      footer: ['#261414', '#f1e2df'],
      soft: '#f6ebe9',
    },
  }),
];
