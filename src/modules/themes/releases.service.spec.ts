import { describe, expect, it } from 'vitest';
import { imagePathsIn } from './releases.service.js';

describe('imagePathsIn', () => {
  it('finds stored image paths at any depth, once each', () => {
    const doc = {
      sections: {
        hero: {
          settings: { image: { path: 'tenant/store/hero.webp', alt: 'x' } },
          blocks: {
            a: { settings: { picture: { path: 'tenant/store/a.webp' } } },
            b: { settings: { picture: { path: 'tenant/store/a.webp' } } },
          },
        },
        gallery: [{ image: { path: 'tenant/store/g1.webp' } }],
      },
    };
    expect(imagePathsIn(doc).sort()).toEqual([
      'tenant/store/a.webp',
      'tenant/store/g1.webp',
      'tenant/store/hero.webp',
    ]);
  });

  it('ignores links, theme pictures and anything that is not a stored path', () => {
    expect(
      imagePathsIn({
        a: { path: 'https://cdn.example.com/x.png' },
        b: { path: '/themes/atelier/hero.jpg' },
        c: { path: 'no-folder.png' },
        d: { path: 'data:image/png;base64,AAAA' },
        e: { path: 42 },
        f: { asset: 'hero' },
        g: null,
        h: 'text',
      }),
    ).toEqual([]);
  });
});
