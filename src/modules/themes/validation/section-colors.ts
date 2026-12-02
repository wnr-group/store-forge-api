import type { SectionColorRule } from '../../../database/schema/theme-presets.js';

const DOCS = [
  'index',
  'collection',
  'product',
  'group_header',
  'group_footer',
  'group_announcement',
] as const;
const HEX = /^#[0-9a-fA-F]{6}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Problems with a preset's section colour rules (empty when valid). */
export function validateSectionColors(rules: unknown): string[] {
  if (!Array.isArray(rules)) return ['sectionColors must be a list.'];
  const problems: string[] = [];
  const seen = new Set<string>();
  rules.forEach((r, i) => {
    const at = `sectionColors[${i}]`;
    if (!isRecord(r)) return void problems.push(`${at} must be an object.`);
    if (!(DOCS as readonly unknown[]).includes(r.doc))
      problems.push(`${at}.doc is not a theme document.`);
    if (typeof r.type !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(r.type))
      problems.push(`${at}.type must be a section type.`);
    if (typeof r.key !== 'string' || !/color/i.test(r.key))
      problems.push(`${at}.key must be a colour setting.`);
    if (typeof r.value !== 'string' || !HEX.test(r.value))
      problems.push(`${at}.value must be a 6-digit hex colour.`);
    const id = `${String(r.doc)}/${String(r.type)}/${String(r.key)}`;
    if (seen.has(id)) problems.push(`${at} repeats ${id}.`);
    seen.add(id);
  });
  return problems;
}

/** Every section node of a document, whatever the nesting. */
function* nodesOf(doc: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(doc)) {
    for (const v of doc) yield* nodesOf(v);
  } else if (isRecord(doc)) {
    if (typeof doc.type === 'string' && isRecord(doc.settings)) yield doc;
    for (const v of Object.values(doc))
      if (typeof v === 'object') yield* nodesOf(v);
  }
}

const slot = (type: string, key: string) => `${type}/${key}`;

/**
 * The colours a theme itself ships in each setting (`type/key`), lower-case, from its catalogue documents, plus every colour any
 * preset of the theme writes there. A store value in this set was never chosen by the merchant, so a preset may replace it.
 */
export function knownColours(
  themeDocuments: Record<string, unknown>,
  allRules: SectionColorRule[],
): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>();
  const add = (doc: string, type: string, key: string, value: unknown) => {
    if (typeof value !== 'string' || !HEX.test(value)) return;
    const id = `${doc}/${slot(type, key)}`;
    if (!known.has(id)) known.set(id, new Set());
    known.get(id)!.add(value.toLowerCase());
  };
  for (const [docKind, doc] of Object.entries(themeDocuments))
    for (const node of nodesOf(doc))
      for (const [key, value] of Object.entries(
        node.settings as Record<string, unknown>,
      ))
        if (/color/i.test(key)) add(docKind, String(node.type), key, value);
  for (const r of allRules) add(r.doc, r.type, r.key, r.value);
  return known;
}

/**
 * Lays a preset's section colours over one theme document. A setting changes only when the section has it and its value is
 * one the theme or a preset wrote (`known`): a colour the merchant picked stays. The input is not modified.
 */
export function applySectionColors<T>(
  doc: T,
  docKind: SectionColorRule['doc'],
  rules: SectionColorRule[],
  known: Map<string, Set<string>> | null,
): { doc: T; changed: boolean } {
  const mine = rules.filter((r) => r.doc === docKind);
  if (mine.length === 0) return { doc, changed: false };
  const next = structuredClone(doc);
  let changed = false;
  for (const node of nodesOf(next))
    for (const r of mine) {
      if (node.type !== r.type) continue;
      const settings = node.settings as Record<string, unknown>;
      const current = settings[r.key];
      if (typeof current !== 'string') continue;
      const stock = known?.get(`${docKind}/${slot(r.type, r.key)}`);
      if (known && !stock?.has(current.toLowerCase())) continue;
      if (current.toLowerCase() === r.value.toLowerCase()) continue;
      settings[r.key] = r.value;
      changed = true;
    }
  return { doc: next, changed };
}

/** The document kinds a set of rules reaches. */
export const docsOf = (rules: SectionColorRule[]) => [
  ...new Set(rules.map((r) => r.doc)),
];
