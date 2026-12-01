import { describe, expect, it } from 'vitest';
import {
  buildTree,
  bySiblingOrder,
  flattenTree,
  type FlatCategory,
} from './categories.hierarchy.js';

const row = (
  id: string,
  parentId: string | null,
  name = id,
  displayOrder = 0,
): FlatCategory => ({ id, parentId, name, displayOrder });

const shape = (nodes: { id: string; children: unknown[] }[]): string =>
  nodes
    .map((n) => {
      const kids = shape(n.children as { id: string; children: unknown[] }[]);
      return kids ? `${n.id}(${kids})` : n.id;
    })
    .join(',');

describe('category hierarchy helpers', () => {
  it('nests a flat list, sorts siblings by display order, then name, then id, and sets depth and childCount', () => {
    const rows = [
      row('android', 'mobiles', 'Android'),
      row('laptops', 'electronics', 'Laptops', 1),
      row('mobiles', 'electronics', 'Mobiles', 0),
      row('electronics', null, 'Electronics'),
      row('books', null, 'Books'),
    ];
    const tree = buildTree(rows, ['electronics', 'books']);
    expect(shape(tree)).toBe('books,electronics(mobiles(android),laptops)');
    const electronics = tree[1];
    expect(electronics).toMatchObject({ depth: 1, childCount: 2 });
    expect(electronics.children[0]).toMatchObject({ id: 'mobiles', depth: 2 });
    expect(electronics.children[0].children[0]).toMatchObject({
      id: 'android',
      depth: 3,
      childCount: 0,
    });
  });

  it('breaks ties between identical order and name by id, so the result is deterministic', () => {
    const a = row('a-id', null, 'Same');
    const b = row('b-id', null, 'Same');
    expect([b, a].sort(bySiblingOrder).map((r) => r.id)).toEqual([
      'a-id',
      'b-id',
    ]);
    expect(shape(buildTree([b, a], ['b-id', 'a-id']))).toBe('a-id,b-id');
  });

  it('builds a subtree from any root and ignores the parent outside the list', () => {
    const rows = [row('m', 'e', 'Mobiles'), row('a', 'm', 'Android')];
    const tree = buildTree(rows, ['m']);
    expect(shape(tree)).toBe('m(a)');
    expect(tree[0].depth).toBe(1);
  });

  it('copes with a very deep chain (no depth limit)', () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      row(`n${i}`, i === 0 ? null : `n${i - 1}`),
    );
    let node = buildTree(rows, ['n0'])[0];
    let depth = 1;
    while (node.children.length) {
      node = node.children[0];
      depth++;
    }
    expect(depth).toBe(300);
    expect(node.depth).toBe(300);
  });

  it('leaves out rows that cannot be reached from the roots, including a loop, without hanging', () => {
    const rows = [
      row('root', null),
      row('child', 'root'),
      row('loop-a', 'loop-b'),
      row('loop-b', 'loop-a'),
    ];
    expect(shape(buildTree(rows, ['root']))).toBe('root(child)');
  });

  it("does not visit a node twice when a root is also listed as someone else's child", () => {
    const rows = [row('a', 'b'), row('b', 'a')];
    const tree = buildTree(rows, ['a']);
    expect(shape(tree)).toBe('a(b)');
  });

  it('flattens depth first, parents before children', () => {
    const rows = [
      row('e', null),
      row('m', 'e', 'M'),
      row('a', 'm', 'A'),
      row('l', 'e', 'L', 1),
    ];
    const flat = flattenTree(buildTree(rows, ['e']));
    expect(flat.map((n) => n.id)).toEqual(['e', 'm', 'a', 'l']);
    expect(flat.every((n) => !('children' in n))).toBe(true);
    expect(flat.map((n) => n.depth)).toEqual([1, 2, 3, 2]);
  });
});
