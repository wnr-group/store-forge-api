import { describe, expect, it } from 'vitest';
import {
  applyPresetTokens,
  validatePresetTokens,
} from '../validation/preset-tokens.js';
import { validateSectionColors } from '../validation/section-colors.js';
import { PRESET_CATALOGUE } from './presets.js';
import { slotsOfTheme } from './preset-builder.js';
import { THEME_CATALOGUE } from './themes.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex: string) => {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** CIE Lab colour difference (perceptual), so "different" means different to the eye, not just to RGB maths. */
const lab = (hex: string) => {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const x = (0.4124 * r! + 0.3576 * g! + 0.1805 * b!) / 0.95047;
  const y = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  const z = (0.0193 * r! + 0.1192 * g! + 0.9505 * b!) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))] as const;
};
const deltaE = (a: string, b: string) => {
  const [x, y] = [lab(a), lab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};
/** Mirrors the storefront (lib/templates/engine/theme-style.ts): the text colour on a fill is black or white by luminance. */
const readableOn = (hex: string) =>
  luminance(hex) > 0.4 ? '#111111' : '#ffffff';

const presetEntries = Object.entries(PRESET_CATALOGUE).flatMap(([slug, list]) =>
  list.map((p) => ({
    id: `${slug}/${p.key}`,
    colors: p.tokens.colors as Record<string, string>,
  })),
);

describe('theme presets', () => {
  it('give every catalogue theme exactly three presets with unique keys', () => {
    for (const theme of THEME_CATALOGUE) {
      const presets = PRESET_CATALOGUE[theme.slug] ?? [];
      expect(presets, theme.slug).toHaveLength(3);
      expect(new Set(presets.map((p) => p.key)).size).toBe(3);
      expect(new Set(presets.map((p) => p.sortOrder)).size).toBe(3);
    }
    expect(Object.keys(PRESET_CATALOGUE).sort()).toEqual(
      THEME_CATALOGUE.map((t) => t.slug).sort(),
    );
  });

  it('never reuse a palette: every preset is clearly different from every other preset, in any theme', () => {
    const tooClose: string[] = [];
    for (let i = 0; i < presetEntries.length; i += 1)
      for (let j = i + 1; j < presetEntries.length; j += 1) {
        const a = presetEntries[i]!;
        const b = presetEntries[j]!;
        const primary = deltaE(a.colors.primary!, b.colors.primary!);
        const accent = deltaE(a.colors.accent!, b.colors.accent!);
        const secondary = deltaE(a.colors.secondary!, b.colors.secondary!);
        const page = deltaE(a.colors.background!, b.colors.background!);
        // Brand and accent weigh most; the page and secondary colours add to it.
        const score = primary + accent + secondary * 0.5 + page * 0.5;
        if ((primary < 18 && accent < 18) || score < 50)
          tooClose.push(
            `${a.id} ~ ${b.id} (score ${Math.round(score)}, primary ${Math.round(primary)}, accent ${Math.round(accent)})`,
          );
      }
    expect(tooClose).toEqual([]);
  });

  for (const [slug, presets] of Object.entries(PRESET_CATALOGUE))
    for (const preset of presets)
      describe(`${slug}/${preset.key}`, () => {
        it('passes the same validation as a merchant edit and only sets design tokens', () => {
          expect(validatePresetTokens(preset.tokens, TENANT)).toEqual([]);
          expect(validateSectionColors(preset.sectionColors ?? [])).toEqual([]);
        });

        it('colours every colour setting the theme hard-codes, and nothing else', () => {
          const wanted = slotsOfTheme(slug)
            .map((s) => `${s.doc}/${s.type}/${s.key}`)
            .sort();
          const given = (preset.sectionColors ?? [])
            .map((s) => `${s.doc}/${s.type}/${s.key}`)
            .sort();
          expect(given).toEqual(wanted);
        });

        it('keeps the theme layout: the storefront picks layouts from the button radius', () => {
          // theme-style.ts: radius 0 is the editorial layout (Atelier), 4 the home layout (Haven), 12 the grocery layout
          // (Freshly). A preset must keep its theme's radius, and no other theme may land on one of those three.
          const LAYOUT_RADII = [0, 4, 12];
          const stock = (
            THEME_CATALOGUE.find((t) => t.slug === slug)!.documents
              .theme_settings as unknown as {
              settings: { buttons: { radius: number } };
            }
          ).settings.buttons.radius;
          const radius = (preset.tokens.buttons as { radius: number }).radius;
          if (LAYOUT_RADII.includes(stock)) expect(radius).toBe(stock);
          else expect(LAYOUT_RADII).not.toContain(radius);
        });

        it('keeps body text and muted text readable on the page background', () => {
          const c = preset.tokens.colors as Record<string, string>;
          expect(contrast(c.text!, c.background!)).toBeGreaterThanOrEqual(7);
          expect(contrast(c.muted!, c.background!)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(c.primary!, c.background!)).toBeGreaterThanOrEqual(3);
        });

        it('lets the accent stand out on the primary where the look draws it there (market look)', () => {
          if (slug !== 'marketplace') return;
          const c = preset.tokens.colors as Record<string, string>;
          expect(contrast(c.accent!, c.primary!)).toBeGreaterThanOrEqual(3);
        });

        it('has readable text on the fills the storefront draws from the tokens', () => {
          const c = preset.tokens.colors as Record<string, string>;
          for (const fill of [c.primary!, c.accent!])
            expect(contrast(readableOn(fill), fill)).toBeGreaterThanOrEqual(
              4.5,
            );
        });

        it('has readable text on every band, and a readable page text on soft bands', () => {
          const c = preset.tokens.colors as Record<string, string>;
          const rules = preset.sectionColors ?? [];
          for (const bg of rules.filter((r) => r.key === 'backgroundColor')) {
            const text = rules.find(
              (r) =>
                r.doc === bg.doc && r.type === bg.type && r.key === 'textColor',
            );
            // A band with its own text colour needs 4.5; a soft band with none carries the page text colour.
            expect(
              contrast(text?.value ?? c.text!, bg.value),
              `${bg.doc}/${bg.type}`,
            ).toBeGreaterThanOrEqual(text ? 4.5 : 7);
          }
          for (const line of rules.filter((r) => r.key === 'accentColor'))
            expect(
              contrast(line.value, c.background!),
              `${line.doc}/${line.type} accent`,
            ).toBeGreaterThanOrEqual(3);
        });
      });
});

describe('Stride presets', () => {
  it('draw the dark bands and promotion text readably', () => {
    for (const preset of PRESET_CATALOGUE.stride!) {
      const c = preset.tokens.colors as Record<string, string>;
      expect(contrast(bandOf(c), readableOn(bandOf(c)))).toBeGreaterThanOrEqual(
        4.5,
      );
      // Promotion bands put white text on the secondary.
      expect(contrast('#ffffff', c.secondary!)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

/** The dark band colour the storefront derives for Stride (announcement bar, footer, hero overlay): the primary, or a deep secondary. */
function bandOf(c: Record<string, string>): string {
  if (luminance(c.primary!) <= 0.4) return c.primary!;
  const mixed = [1, 3, 5].map((i) =>
    Math.round(parseInt(c.secondary!.slice(i, i + 2), 16) * 0.45)
      .toString(16)
      .padStart(2, '0'),
  );
  return `#${mixed.join('')}`;
}

describe('Stride documents', () => {
  it('hard-code no colour in a section, so presets and the editor control every band', () => {
    const stride = THEME_CATALOGUE.find((t) => t.slug === 'stride')!;
    for (const [kind, doc] of Object.entries(stride.documents)) {
      if (kind === 'theme_settings') continue;
      expect(JSON.stringify(doc), kind).not.toMatch(/#[0-9a-fA-F]{6}/);
    }
  });
});

describe('validatePresetTokens', () => {
  it('refuses groups a preset must not touch', () => {
    expect(validatePresetTokens({ pages: { about: {} } }, TENANT)).not.toEqual(
      [],
    );
    expect(
      validatePresetTokens({ brand: { look: 'sport' } }, TENANT),
    ).not.toEqual([]);
  });

  it('refuses invalid colours', () => {
    expect(
      validatePresetTokens({ colors: { primary: 'red' } }, TENANT),
    ).not.toEqual([]);
  });
});

describe('applyPresetTokens', () => {
  const doc = {
    schemaVersion: 1,
    settings: {
      brand: { look: 'sport' },
      colors: { primary: '#000000', accent: '#111111', custom: '#222222' },
      pages: { about: { title: 'Mine' } },
    },
  };

  it('changes only the named keys and keeps everything else', () => {
    const out = applyPresetTokens(doc, {
      colors: { primary: '#ffffff' },
      buttons: { radius: 8 },
    }) as typeof doc & { settings: Record<string, unknown> };
    expect(out.settings.colors).toEqual({
      primary: '#ffffff',
      accent: '#111111',
      custom: '#222222',
    });
    expect(out.settings.buttons).toEqual({ radius: 8 });
    expect(out.settings.brand).toEqual({ look: 'sport' });
    expect(out.settings.pages).toEqual({ about: { title: 'Mine' } });
    expect(out.schemaVersion).toBe(1);
  });

  it('does not mutate the document it was given', () => {
    applyPresetTokens(doc, { colors: { primary: '#ffffff' } });
    expect(doc.settings.colors.primary).toBe('#000000');
  });
});
