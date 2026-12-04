import {
  validateTemplateDocument,
  type DocumentIssue,
} from './template-document.js';

/**
 * The theme_settings groups a preset may set. `brand` (which storefront look the theme draws), `pages`, `social` and
 * `productPage` are store content or theme identity, so a preset can never touch them.
 */
export const PRESET_TOKEN_GROUPS = [
  'colors',
  'typography',
  'buttons',
  'layout',
  'productCards',
] as const;

type Tokens = Record<string, Record<string, unknown>>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Problems with a set of preset tokens, using the same rules a merchant's own theme settings must pass. */
export function validatePresetTokens(
  tokens: unknown,
  tenantId: string,
): DocumentIssue[] {
  if (!isRecord(tokens))
    return [{ path: '', message: 'Tokens must be an object.' }];
  const issues: DocumentIssue[] = [];
  for (const group of Object.keys(tokens))
    if (!(PRESET_TOKEN_GROUPS as readonly string[]).includes(group))
      issues.push({
        path: `settings.${group}`,
        message: 'A preset cannot set this group.',
      });
  if (issues.length) return issues;
  return validateTemplateDocument(
    { schemaVersion: 1, settings: tokens },
    { kind: 'theme_settings', tenantId },
  );
}

/**
 * Lays preset tokens over a theme_settings document. Only the keys the preset names change; every other key of the
 * same group, every other group (brand, pages, social...) and the schema version are kept as they were.
 */
export function applyPresetTokens(
  doc: Record<string, unknown>,
  tokens: Tokens,
): Record<string, unknown> {
  const settings = isRecord(doc.settings) ? doc.settings : {};
  const next: Record<string, unknown> = { ...settings };
  for (const [group, values] of Object.entries(tokens)) {
    const current = isRecord(settings[group]) ? settings[group] : {};
    next[group] = { ...current, ...values };
  }
  return { ...doc, settings: next };
}
