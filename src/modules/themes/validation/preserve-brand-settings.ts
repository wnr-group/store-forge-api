/**
 * The `settings.brand` keys that belong to the store rather than to a theme, so applying a theme keeps them. Every
 * other setting, `brand.look` included, comes from the theme being applied.
 */
export const PRESERVED_BRAND_KEYS = [
  'favicon',
  'shareImage',
  'whatsappEnabled',
  'whatsappNumber',
  'whatsappMessage',
  'allowSearchIndexing',
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const brandOf = (doc: Record<string, unknown>): Record<string, unknown> => {
  const settings = isRecord(doc.settings) ? doc.settings : {};
  return isRecord(settings.brand) ? settings.brand : {};
};

/**
 * The theme's theme_settings document with the store's own brand settings from its current draft laid over it. A key
 * the draft holds is kept whatever its value (`false`, `''` and `null` are choices); a key it lacks is not added.
 * Neither argument is changed, and with nothing to keep the theme's document is returned as it is.
 */
export function preserveBrandSettings(
  themeDoc: Record<string, unknown>,
  currentDraft: Record<string, unknown>,
): Record<string, unknown> {
  const current = brandOf(currentDraft);
  const kept = PRESERVED_BRAND_KEYS.filter(
    (key) => Object.hasOwn(current, key) && current[key] !== undefined,
  );
  if (!kept.length) return themeDoc;

  const settings = isRecord(themeDoc.settings) ? themeDoc.settings : {};
  return {
    ...themeDoc,
    settings: {
      ...settings,
      brand: {
        ...brandOf(themeDoc),
        ...Object.fromEntries(kept.map((key) => [key, current[key]])),
      },
    },
  };
}
