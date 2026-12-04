import { describe, expect, it } from 'vitest';
import type { SectionColorRule } from '../../../database/schema/theme-presets.js';
import {
  applySectionColors,
  knownColours,
  validateSectionColors,
} from './section-colors.js';

const footer = (bg: string, text: string) => ({
  schemaVersion: 1,
  sections: {
    footer: {
      type: 'footer',
      settings: { backgroundColor: bg, textColor: text, copyrightText: 'x' },
    },
  },
  order: ['footer'],
});

const stock = { group_footer: footer('#1c1917', '#faf7f2') };
const presetA: SectionColorRule[] = [
  {
    doc: 'group_footer',
    type: 'footer',
    key: 'backgroundColor',
    value: '#111111',
  },
  { doc: 'group_footer', type: 'footer', key: 'textColor', value: '#ffffff' },
];
const presetB: SectionColorRule[] = [
  {
    doc: 'group_footer',
    type: 'footer',
    key: 'backgroundColor',
    value: '#0b3d91',
  },
  { doc: 'group_footer', type: 'footer', key: 'textColor', value: '#eeeeee' },
];
const known = knownColours(stock, [...presetA, ...presetB]);

const settingsOf = (doc: ReturnType<typeof footer>) =>
  doc.sections.footer.settings;

describe('applySectionColors', () => {
  it('recolours a setting that still holds the theme colour', () => {
    const out = applySectionColors(
      footer('#1c1917', '#faf7f2'),
      'group_footer',
      presetA,
      known,
    );
    expect(out.changed).toBe(true);
    expect(settingsOf(out.doc)).toMatchObject({
      backgroundColor: '#111111',
      textColor: '#ffffff',
      copyrightText: 'x',
    });
  });

  it('moves from one preset to another, because a preset colour was never chosen by the merchant', () => {
    const first = applySectionColors(
      footer('#1c1917', '#faf7f2'),
      'group_footer',
      presetA,
      known,
    ).doc;
    const second = applySectionColors(first, 'group_footer', presetB, known);
    expect(settingsOf(second.doc)).toMatchObject({
      backgroundColor: '#0b3d91',
      textColor: '#eeeeee',
    });
  });

  it('keeps a colour the merchant chose, and still recolours the one they did not', () => {
    const out = applySectionColors(
      footer('#ff00aa', '#faf7f2'),
      'group_footer',
      presetA,
      known,
    );
    expect(settingsOf(out.doc)).toMatchObject({
      backgroundColor: '#ff00aa',
      textColor: '#ffffff',
    });
  });

  it('matches colours regardless of case', () => {
    const out = applySectionColors(
      footer('#1C1917', '#FAF7F2'),
      'group_footer',
      presetA,
      known,
    );
    expect(settingsOf(out.doc).backgroundColor).toBe('#111111');
  });

  it('does nothing for another document, and does not change its input', () => {
    const doc = footer('#1c1917', '#faf7f2');
    const other = applySectionColors(doc, 'group_announcement', presetA, known);
    expect(other.changed).toBe(false);
    applySectionColors(doc, 'group_footer', presetA, known);
    expect(settingsOf(doc).backgroundColor).toBe('#1c1917');
  });

  it('leaves a setting the merchant removed alone', () => {
    const doc = footer('#1c1917', '#faf7f2');
    delete (doc.sections.footer.settings as Record<string, unknown>).textColor;
    const out = applySectionColors(doc, 'group_footer', presetA, known);
    expect(settingsOf(out.doc)).not.toHaveProperty('textColor');
  });

  it('reports no change when the colours already match', () => {
    expect(
      applySectionColors(
        footer('#111111', '#ffffff'),
        'group_footer',
        presetA,
        known,
      ).changed,
    ).toBe(false);
  });
});

describe('validateSectionColors', () => {
  it('accepts a valid list and refuses bad rules', () => {
    expect(validateSectionColors(presetA)).toEqual([]);
    expect(validateSectionColors('x')).not.toEqual([]);
    expect(
      validateSectionColors([
        {
          doc: 'nope',
          type: 'footer',
          key: 'backgroundColor',
          value: '#111111',
        },
      ]),
    ).not.toEqual([]);
    expect(
      validateSectionColors([
        { doc: 'index', type: 'hero', key: 'title', value: '#111111' },
      ]),
    ).not.toEqual([]);
    expect(
      validateSectionColors([
        { doc: 'index', type: 'hero', key: 'accentColor', value: 'red' },
      ]),
    ).not.toEqual([]);
    expect(validateSectionColors([...presetA, presetA[0]!])).not.toEqual([]);
  });
});
