import type { SectionColorRule } from '../../../database/schema/theme-presets.js';
import type { ThemePresetDefinition } from './presets.js';
import { THEME_CATALOGUE } from './themes.js';

type Pair = [background: string, text: string];
type AccentSource = 'primary' | 'secondary' | 'accent';

export interface PresetSpec {
  key: string;
  name: string;
  description: string;
  sortOrder: number;
  colors: {
    primary: string;
    secondary: string;
    background: string;
    text: string;
    accent: string;
    muted: string;
    border: string;
  };
  typography: {
    headingFont: string;
    bodyFont: string;
    headingWeight: number;
    lineHeight: number;
    baseSize?: number;
    bodyWeight?: number;
  };
  layout?: { pageWidth?: number; gridGap?: number };
  /** Button corner radius in px. */
  radius: number;
  /** The coloured bands the theme hard-codes, as [background, text]. Give every band the theme has. */
  bands: { announce: Pair; footer: Pair; promo?: Pair; soft?: string };
}

/** Which theme colour the theme draws its hero rule and product-grid accents in (they are hard-coded hex in the theme). */
export interface AccentSemantics {
  hero: AccentSource;
  grid: AccentSource;
}

type Doc = SectionColorRule['doc'];

interface Slot {
  doc: Doc;
  type: string;
  key: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function* nodesOf(doc: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(doc)) for (const v of doc) yield* nodesOf(v);
  else if (isRecord(doc)) {
    if (typeof doc.type === 'string' && isRecord(doc.settings)) yield doc;
    for (const v of Object.values(doc))
      if (typeof v === 'object') yield* nodesOf(v);
  }
}

/** The colour settings a theme hard-codes in its documents: the slots a preset has to colour. */
export function slotsOfTheme(slug: string): Slot[] {
  const theme = THEME_CATALOGUE.find((t) => t.slug === slug);
  if (!theme) throw new Error(`Unknown theme ${slug}.`);
  const slots = new Map<string, Slot>();
  for (const [doc, body] of Object.entries(theme.documents)) {
    if (doc === 'theme_settings') continue;
    for (const node of nodesOf(body))
      for (const [key, value] of Object.entries(
        node.settings as Record<string, unknown>,
      ))
        if (/color/i.test(key) && typeof value === 'string' && value)
          slots.set(`${doc}/${String(node.type)}/${key}`, {
            doc: doc as Doc,
            type: String(node.type),
            key,
          });
  }
  return [...slots.values()];
}

function colourFor(
  slot: Slot,
  spec: PresetSpec,
  accents: AccentSemantics,
): string {
  const { announce, footer, promo, soft } = spec.bands;
  const isText = /^textColor$/.test(slot.key);
  const pick = (pair: Pair | undefined, what: string) => {
    if (!pair)
      throw new Error(
        `${spec.key}: the theme has a ${what}; give it in bands.`,
      );
    return isText ? pair[1] : pair[0];
  };
  if (slot.type === 'announcement-bar')
    return pick(announce, 'announcement bar');
  if (slot.type === 'footer') return pick(footer, 'footer');
  if (slot.type === 'promotional-banner') return pick(promo, 'promotion band');
  if (slot.key === 'accentColor') {
    const source = slot.type === 'hero' ? accents.hero : accents.grid;
    return spec.colors[source];
  }
  if (slot.key === 'backgroundColor' && soft) return soft;
  throw new Error(
    `${spec.key}: no colour for ${slot.doc}/${slot.type}/${slot.key} (missing bands.soft?).`,
  );
}

/** Builds a preset: design tokens plus an explicit colour for every hard-coded section colour of the theme. */
export function definePreset(
  theme: string,
  accents: AccentSemantics,
  spec: PresetSpec,
): ThemePresetDefinition {
  const sectionColors: SectionColorRule[] = slotsOfTheme(theme).map((slot) => ({
    ...slot,
    value: colourFor(slot, spec, accents),
  }));
  return {
    key: spec.key,
    name: spec.name,
    description: spec.description,
    version: 1,
    sortOrder: spec.sortOrder,
    tokens: {
      colors: { ...spec.colors },
      typography: {
        baseSize: 16,
        bodyWeight: 400,
        ...spec.typography,
      },
      ...(spec.layout ? { layout: { ...spec.layout } } : {}),
      buttons: { radius: spec.radius },
    },
    sectionColors,
  };
}
