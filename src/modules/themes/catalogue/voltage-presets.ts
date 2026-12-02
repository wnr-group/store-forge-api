import { definePreset } from './preset-builder.js';
import type { ThemePresetDefinition } from './presets.js';

/**
 * Voltage: consumer electronics, crisp and technical, with heavy headings and 8px corners.
 * - Ultraviolet: a cool white page with violet and an electric cyan accent.
 * - Carbon Sky: a carbon dark page with sky blue and a coral accent.
 * - Titanium: brushed grey, steel ink and a crimson accent.
 */
const accents = { hero: 'primary', grid: 'primary' } as const;

export const voltagePresets: ThemePresetDefinition[] = [
  definePreset('voltage', accents, {
    key: 'ultraviolet',
    name: 'Ultraviolet',
    description:
      'A cool white page with deep violet and an electric cyan accent. Fresh and modern for new-generation gadgets.',
    sortOrder: 1,
    colors: {
      primary: '#5b21b6',
      secondary: '#6d5fa3',
      background: '#faf9ff',
      text: '#1b1530',
      accent: '#22d3ee',
      muted: '#6b6384',
      border: '#e4def5',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 800,
      lineHeight: 1.5,
    },
    layout: { pageWidth: 1360, gridGap: 24 },
    radius: 8,
    bands: {
      announce: ['#1b1530', '#f3f0ff'],
      footer: ['#1b1530', '#d9d2f2'],
      promo: ['#5b21b6', '#ffffff'],
      soft: '#f0ecff',
    },
  }),
  definePreset('voltage', accents, {
    key: 'carbon-sky',
    name: 'Carbon Sky',
    description:
      'A carbon-dark page, sky blue controls and a coral accent. Made for gaming, audio and high-end hardware.',
    sortOrder: 2,
    colors: {
      primary: '#38bdf8',
      secondary: '#1e3a5f',
      background: '#0b0f14',
      text: '#e6edf3',
      accent: '#ff8fa3',
      muted: '#8b98a8',
      border: '#1f2a37',
    },
    typography: {
      headingFont: 'manrope',
      bodyFont: 'inter',
      headingWeight: 800,
      lineHeight: 1.5,
    },
    layout: { pageWidth: 1360, gridGap: 24 },
    radius: 10,
    bands: {
      announce: ['#0f2a44', '#e6f4ff'],
      footer: ['#111821', '#c9d4e0'],
      promo: ['#38bdf8', '#04121c'],
      soft: '#111821',
    },
  }),
  definePreset('voltage', accents, {
    key: 'titanium',
    name: 'Titanium',
    description:
      'Brushed grey, steel ink and a single crimson accent. Sober and precise for professional equipment.',
    sortOrder: 3,
    colors: {
      primary: '#2b3340',
      secondary: '#5d6978',
      background: '#eef1f4',
      text: '#14181d',
      accent: '#be185d',
      muted: '#5f6b7a',
      border: '#d3d9e0',
    },
    typography: {
      headingFont: 'inter',
      bodyFont: 'inter',
      headingWeight: 700,
      lineHeight: 1.5,
    },
    layout: { pageWidth: 1360, gridGap: 24 },
    radius: 6,
    bands: {
      announce: ['#be185d', '#ffffff'],
      footer: ['#14181d', '#dfe4ea'],
      promo: ['#2b3340', '#ffffff'],
      soft: '#e3e8ed',
    },
  }),
];
