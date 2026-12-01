import { describe, expect, it } from 'vitest';
import {
  choosePrimary,
  diffAssignments,
  finalSet,
} from './product-categories.rules.js';

const at = (categoryId: string, ms: number) => ({
  categoryId,
  createdAt: new Date(ms),
});

describe('choosePrimary', () => {
  it('is null when nothing is assigned', () => {
    expect(
      choosePrimary({ finalIds: [], current: 'a', requested: 'a' }),
    ).toBeNull();
  });

  it('prefers the requested category when it is assigned', () => {
    expect(
      choosePrimary({
        finalIds: ['a', 'b', 'c'],
        current: 'a',
        requested: 'c',
      }),
    ).toBe('c');
  });

  it('ignores a requested category that is not assigned (the caller rejects that case)', () => {
    expect(
      choosePrimary({ finalIds: ['a', 'b'], current: 'b', requested: 'z' }),
    ).toBe('b');
  });

  it('keeps the current primary while it is still assigned', () => {
    expect(choosePrimary({ finalIds: ['b', 'a'], current: 'b' })).toBe('b');
  });

  it('uses the first requested category when there is no current primary', () => {
    expect(
      choosePrimary({
        finalIds: ['a', 'b', 'c'],
        current: null,
        requestOrder: ['c', 'a', 'b'],
      }),
    ).toBe('c');
  });

  it('falls back to the oldest remaining assignment when the primary was removed', () => {
    expect(
      choosePrimary({
        finalIds: ['b', 'c'],
        current: 'a',
        existing: [at('c', 1000), at('b', 2000), at('a', 500)],
      }),
    ).toBe('c');
  });

  it('breaks an age tie by category id so the answer is always the same', () => {
    const existing = [at('b', 1000), at('a', 1000)];
    expect(
      choosePrimary({ finalIds: ['b', 'a'], current: null, existing }),
    ).toBe('a');
    expect(
      choosePrimary({ finalIds: ['a', 'b'], current: null, existing }),
    ).toBe('a');
  });
});

describe('diffAssignments and finalSet', () => {
  it('finds what to add and what to remove', () => {
    expect(diffAssignments(['a', 'b'], ['b', 'c', 'd'])).toEqual({
      toAdd: ['c', 'd'],
      toRemove: ['a'],
    });
    expect(diffAssignments([], [])).toEqual({ toAdd: [], toRemove: [] });
  });

  it('add keeps the current ones, replace swaps them, remove drops some; duplicates are ignored', () => {
    expect(finalSet('add', ['a'], ['b', 'b', 'a'])).toEqual(['a', 'b']);
    expect(finalSet('replace', ['a', 'z'], ['b', 'b', 'a'])).toEqual([
      'b',
      'a',
    ]);
    expect(finalSet('replace', ['a'], [])).toEqual([]);
    expect(finalSet('remove', ['a', 'b', 'c'], ['b', 'x'])).toEqual(['a', 'c']);
  });
});
