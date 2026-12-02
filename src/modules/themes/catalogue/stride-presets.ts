import type { ThemePresetDefinition } from './presets.js';

/**
 * Stride presets: three looks for a sportswear and activewear storefront. They keep Stride's sport structure (slanted
 * capitals, pill or rounded controls, 4:5 cards) and change only colour, type, corner radius and spacing.
 *
 * - Track Day: bright performance retail. White page, ink navy, cobalt and a single amber accent.
 * - Night Run: dark, high-contrast running and training store. Near-black page, near-white ink, electric indigo and one
 *   acid-lime accent.
 * - Studio Clay: calm athleisure and studio wear. Warm paper, forest green and clay, softer shapes.
 *
 * Palette rules the storefront relies on (checked in presets.spec.ts): the primary is the ink and button colour, so it must
 * read on the page; the secondary is the promotion band behind white text (on a dark page the storefront derives a readable
 * text shade of it); the accent carries black or white text, so it is either light or deep. The dark bands (announcement bar,
 * footer, hero overlay) are drawn from the primary, or from a deep shade of the secondary when the primary is light.
 */
export const stridePresets: ThemePresetDefinition[] = [
  {
    key: 'track-day',
    name: 'Track Day',
    description:
      'Bright and energetic: crisp white, ink navy and cobalt with one amber accent. Made for performance retail.',
    version: 1,
    sortOrder: 1,
    tokens: {
      colors: {
        primary: '#101828',
        secondary: '#1d4ed8',
        background: '#ffffff',
        text: '#101828',
        accent: '#ffa51f',
        muted: '#5b6475',
        border: '#e4e7ec',
      },
      typography: {
        headingFont: 'archivo',
        bodyFont: 'inter',
        baseSize: 16,
        headingWeight: 800,
        bodyWeight: 400,
        lineHeight: 1.6,
      },
      layout: { pageWidth: 1720, gridGap: 24 },
      buttons: { radius: 50 },
    },
  },
  {
    key: 'night-run',
    name: 'Night Run',
    description:
      'Dark and high-contrast: a near-black page, near-white type, electric indigo and one acid-lime accent. Made for running and training.',
    version: 1,
    sortOrder: 2,
    tokens: {
      colors: {
        primary: '#f2f4f7',
        secondary: '#4f46e5',
        background: '#0d1117',
        text: '#f2f4f7',
        accent: '#c8f031',
        muted: '#9aa3b2',
        border: '#232a36',
      },
      typography: {
        headingFont: 'archivo',
        bodyFont: 'inter',
        baseSize: 16,
        headingWeight: 800,
        bodyWeight: 400,
        lineHeight: 1.55,
      },
      layout: { pageWidth: 1720, gridGap: 20 },
      buttons: { radius: 6 },
    },
  },
  {
    key: 'studio-clay',
    name: 'Studio Clay',
    description:
      'Calm and warm: paper-white, forest green and clay with softer corners and more air. Made for athleisure and studio wear.',
    version: 1,
    sortOrder: 3,
    tokens: {
      colors: {
        primary: '#2f4a3b',
        secondary: '#8a5a44',
        background: '#faf6f0',
        text: '#2b2a26',
        accent: '#e8a77a',
        muted: '#6f695d',
        border: '#e7dfd2',
      },
      typography: {
        headingFont: 'manrope',
        bodyFont: 'dm-sans',
        baseSize: 16,
        headingWeight: 700,
        bodyWeight: 400,
        lineHeight: 1.7,
      },
      layout: { pageWidth: 1440, gridGap: 28 },
      buttons: { radius: 14 },
    },
  },
];
