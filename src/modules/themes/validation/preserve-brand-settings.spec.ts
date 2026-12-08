import { describe, expect, it } from 'vitest';
import {
  PRESERVED_BRAND_KEYS,
  preserveBrandSettings,
} from './preserve-brand-settings.js';

const OWN = {
  favicon: { path: 't1/store/favicon.png' },
  shareImage: { path: 't1/store/share.jpg', alt: 'Our shop' },
  whatsappEnabled: true,
  whatsappNumber: '+919876543210',
  whatsappMessage: 'Hello, I have a question.',
  allowSearchIndexing: true,
};

const doc = (settings: Record<string, unknown>) => ({
  schemaVersion: 1,
  settings,
});

describe('preserveBrandSettings', () => {
  it('names exactly the six approved keys', () => {
    expect([...PRESERVED_BRAND_KEYS]).toEqual(Object.keys(OWN));
  });

  it('keeps all six and takes the look from the new theme', () => {
    const out = preserveBrandSettings(
      doc({ brand: { look: 'boutique' } }),
      doc({ brand: { ...OWN, look: 'sport' } }),
    );
    expect(out).toEqual(doc({ brand: { ...OWN, look: 'boutique' } }));
  });

  it.each([false, '', null, 0])('keeps a stored %j', (value) => {
    const stored = Object.fromEntries(
      PRESERVED_BRAND_KEYS.map((key) => [key, value]),
    );
    const out = preserveBrandSettings(doc({}), doc({ brand: stored }));
    expect(out).toEqual(doc({ brand: stored }));
  });

  it("lets the store's value win over one the theme defines", () => {
    const out = preserveBrandSettings(
      doc({ brand: { allowSearchIndexing: true, whatsappMessage: 'Theme' } }),
      doc({ brand: { allowSearchIndexing: false } }),
    );
    expect(out.settings).toEqual({
      brand: { allowSearchIndexing: false, whatsappMessage: 'Theme' },
    });
  });

  it('does not carry the old look to a theme without a brand group', () => {
    const out = preserveBrandSettings(
      doc({ colors: { primary: '#000000' } }),
      doc({ brand: { look: 'sport', whatsappEnabled: false } }),
    );
    expect(out.settings).toEqual({
      colors: { primary: '#000000' },
      brand: { whatsappEnabled: false },
    });
  });

  it('copies no other brand key and no other group', () => {
    const theme = doc({ colors: { primary: '#111111' }, social: {} });
    const out = preserveBrandSettings(
      theme,
      doc({
        brand: { slogan: 'Old', whatsappNumber: '1' },
        colors: { primary: '#222222', accent: '#333333' },
        social: { instagram: 'https://instagram.com/shop' },
        layout: { categoryNavigation: true },
      }),
    );
    expect(out).toEqual(
      doc({
        colors: { primary: '#111111' },
        social: {},
        brand: { whatsappNumber: '1' },
      }),
    );
  });

  it.each([
    ['no settings', { schemaVersion: 1 }],
    ['no brand group', doc({ colors: {} })],
    ['a brand group with only a look', doc({ brand: { look: 'sport' } })],
    ['a brand that is not an object', doc({ brand: 'nonsense' })],
    ['settings that are not an object', { schemaVersion: 1, settings: [] }],
    ['an undefined value', doc({ brand: { favicon: undefined } })],
  ])(
    "returns the theme's document untouched for a draft with %s",
    (_, draft) => {
      const theme = doc({ colors: { primary: '#111111' } });
      const out = preserveBrandSettings(theme, draft);
      expect(out).toBe(theme);
      expect(out.settings).not.toHaveProperty('brand');
    },
  );

  it('changes neither argument', () => {
    const theme = doc({ brand: { look: 'market' }, colors: {} });
    const draft = doc({ brand: { ...OWN, look: 'sport' } });
    const before = structuredClone({ theme, draft });
    const out = preserveBrandSettings(theme, draft);
    expect({ theme, draft }).toEqual(before);
    expect(out).not.toBe(theme);
  });
});
