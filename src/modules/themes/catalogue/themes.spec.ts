import { describe, expect, it } from 'vitest';
import { THEME_DOCUMENT_KINDS } from '../../../database/schema/templates.js';
import { evaluateReadiness } from '../../studio/readiness/engine.js';
import { loadManifests } from '../../studio/readiness/manifests.js';
import { validateTemplateDocument } from '../validation/template-document.js';
import { THEME_CATALOGUE } from './themes.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('theme catalogue', () => {
  it('covers the six required industries with unique slugs', () => {
    expect([...new Set(THEME_CATALOGUE.map((t) => t.industry))].sort()).toEqual(
      ['beauty', 'electronics', 'fashion', 'general', 'grocery', 'home'],
    );
    const slugs = THEME_CATALOGUE.map((t) => t.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('Stride asks the storefront for the sport look and uses its own fonts', () => {
    const stride = THEME_CATALOGUE.find((t) => t.slug === 'stride')!;
    const settings = (
      stride.documents.theme_settings as unknown as {
        settings: {
          brand: { look: string };
          typography: { headingFont: string; bodyFont: string };
        };
      }
    ).settings;
    expect(settings.brand.look).toBe('sport');
    expect(settings.typography.headingFont).toBe('archivo');
    expect(settings.typography.bodyFont).toBe('plus-jakarta-sans');
  });

  it('Marketplace asks the storefront for the market look and uses its own fonts', () => {
    const marketplace = THEME_CATALOGUE.find((t) => t.slug === 'marketplace')!;
    const settings = (
      marketplace.documents.theme_settings as unknown as {
        settings: {
          brand: { look: string };
          typography: { headingFont: string; bodyFont: string };
        };
      }
    ).settings;
    expect(settings.brand.look).toBe('market');
    expect(settings.typography.headingFont).toBe('plus-jakarta-sans');
    expect(settings.typography.bodyFont).toBe('inter');
  });

  it('Maison asks the storefront for the boutique look and uses its own fonts', () => {
    const maison = THEME_CATALOGUE.find((t) => t.slug === 'maison')!;
    const settings = (
      maison.documents.theme_settings as unknown as {
        settings: {
          brand: { look: string };
          typography: { headingFont: string; bodyFont: string };
        };
      }
    ).settings;
    expect(settings.brand.look).toBe('boutique');
    expect(settings.typography.headingFont).toBe('cormorant-garamond');
    expect(settings.typography.bodyFont).toBe('jost');
  });

  for (const theme of THEME_CATALOGUE) {
    describe(theme.name, () => {
      it('defines every template kind', () => {
        expect(Object.keys(theme.documents).sort()).toEqual(
          [...THEME_DOCUMENT_KINDS].sort(),
        );
      });

      for (const kind of THEME_DOCUMENT_KINDS) {
        it(`${kind} passes server validation`, () => {
          expect(
            validateTemplateDocument(theme.documents[kind], {
              kind,
              tenantId: TENANT,
            }),
          ).toEqual([]);
        });
      }
    });
  }

  describe('About and Contact pages', () => {
    type Node = {
      type: string;
      settings: Record<string, unknown>;
      blocks: Record<string, Node>;
    };
    const pagesOf = (t: (typeof THEME_CATALOGUE)[number]) =>
      (
        t.documents.theme_settings as unknown as {
          settings: { pages?: Record<string, unknown> };
        }
      ).settings.pages ?? {};
    const walk = (n: Node, visit: (n: Node) => void) => {
      visit(n);
      for (const child of Object.values(n.blocks ?? {})) walk(child, visit);
    };
    const nodesOf = (doc: unknown): Node[] => {
      const out: Node[] = [];
      for (const section of Object.values(
        (doc as { sections: Record<string, Node> }).sections,
      ))
        walk(section, (n) => out.push(n));
      return out;
    };

    it('gives every theme both pages, because every header and footer links to /about and /contact', () => {
      for (const theme of THEME_CATALOGUE) {
        const pages = pagesOf(theme);
        expect(Object.keys(pages).sort(), theme.slug).toEqual([
          'about',
          'contact',
        ]);
      }
    });

    // The six themes that share one page builder; Maison, Marketplace and Stride have hand-built pages of their own.
    const BUILT = THEME_CATALOGUE.filter((t) =>
      ['atelier', 'voltage', 'lumiere', 'haven', 'freshly', 'plain'].includes(
        t.slug,
      ),
    );

    it('opens every page with a heading and ends it with a closing banner', () => {
      for (const theme of BUILT)
        for (const key of ['about', 'contact'] as const) {
          const doc = pagesOf(theme)[key] as {
            order: string[];
            sections: Record<string, Node>;
          };
          const first = doc.sections[doc.order[0]!]!;
          const heading =
            first.settings.heading ??
            Object.values(first.blocks).find((b) => b.type === 'heading')
              ?.settings.text;
          expect(String(heading ?? ''), `${theme.slug} ${key}`).not.toBe('');
          const last = doc.sections[doc.order[doc.order.length - 1]!]!;
          expect(last.type, `${theme.slug} ${key}`).toBe('promotional-banner');
        }
    });

    it('is unique to each theme: no shared wording, and only its own pictures', () => {
      for (const key of ['about', 'contact'] as const) {
        const texts = THEME_CATALOGUE.map((t) =>
          JSON.stringify(pagesOf(t)[key]),
        );
        expect(new Set(texts).size, key).toBe(THEME_CATALOGUE.length);
      }
      for (const theme of THEME_CATALOGUE)
        for (const key of ['about', 'contact'] as const)
          for (const n of nodesOf(pagesOf(theme)[key])) {
            const image = n.settings.image as { asset?: string } | undefined;
            if (image?.asset)
              expect(
                image.asset.startsWith(`${theme.slug}/`),
                `${theme.slug} ${key}`,
              ).toBe(true);
          }
    });

    it('describes every picture on the pages, because the publish checks refuse a picture without alt text', () => {
      for (const theme of BUILT)
        for (const key of ['about', 'contact'] as const)
          for (const n of nodesOf(pagesOf(theme)[key])) {
            const image = n.settings.image as
              { asset?: string; alt?: string } | undefined;
            if (image?.asset)
              expect((image.alt ?? '').trim(), `${theme.slug} ${key}`).not.toBe(
                '',
              );
          }
    });

    it('passes the Studio publish checks cleanly (no blocker, and no warning a merchant would have to acknowledge)', () => {
      for (const theme of BUILT)
        for (const key of ['about', 'contact'] as const) {
          const report = evaluateReadiness({
            tenantId: TENANT,
            storeId: '33333333-3333-4333-8333-333333333333',
            store: { timezone: 'Asia/Kolkata', currency: 'INR' },
            documents: [
              {
                id: '22222222-2222-4222-8222-222222222222',
                kind: 'index',
                name: `${theme.slug} ${key}`,
                document: pagesOf(theme)[key],
              },
            ],
            manifests: loadManifests(),
            now: new Date('2026-06-15T12:00:00Z'),
            availability: {},
            purchaseFlowLive: false,
            actor: { userId: '44444444-4444-4444-8444-444444444444' },
          } as never);
          expect(
            report.issues.map((i) => `${i.severity} ${i.ruleId}`),
            `${theme.slug} ${key}`,
          ).toEqual([]);
        }
    });

    it('only links to the shop, the other page or an e-mail address (the six built themes)', () => {
      const allowed =
        /^(\/collections|\/contact|\/about|mailto:[^\s]+@[^\s]+)$/;
      for (const theme of BUILT)
        for (const key of ['about', 'contact'] as const)
          for (const n of nodesOf(pagesOf(theme)[key]))
            for (const field of ['link', 'ctaLink'])
              if (typeof n.settings[field] === 'string')
                expect(n.settings[field], `${theme.slug} ${key}`).toMatch(
                  allowed,
                );
    });

    it('keeps each theme document inside the size limit and every block id unique per page', () => {
      for (const theme of THEME_CATALOGUE) {
        expect(
          Buffer.byteLength(JSON.stringify(theme.documents.theme_settings)),
          theme.slug,
        ).toBeLessThan(262_144);
        for (const key of ['about', 'contact'] as const) {
          const ids: string[] = [];
          const doc = pagesOf(theme)[key] as { sections: Record<string, Node> };
          for (const [sid, section] of Object.entries(doc.sections)) {
            ids.push(sid);
            walk(section, (n) => {
              for (const bid of Object.keys(n.blocks ?? {})) ids.push(bid);
            });
          }
          expect(new Set(ids).size, `${theme.slug} ${key}`).toBe(ids.length);
        }
      }
    });
  });

  it('gives each theme a distinct design, not a recoloured copy', () => {
    const signature = (t: (typeof THEME_CATALOGUE)[number]) =>
      JSON.stringify(
        (t.documents.index as { order: string[] }).order.map(
          (id) =>
            (
              t.documents.index as {
                sections: Record<string, { type: string }>;
              }
            ).sections[id]!.type,
        ),
      );
    expect(new Set(THEME_CATALOGUE.map(signature)).size).toBe(
      THEME_CATALOGUE.length,
    );
    const fonts = new Set(
      THEME_CATALOGUE.map((t) =>
        JSON.stringify(
          (
            t.documents.theme_settings as unknown as {
              settings: { typography: { headingFont: string } };
            }
          ).settings.typography,
        ),
      ),
    );
    expect(fonts.size).toBeGreaterThanOrEqual(4);
  });
});
