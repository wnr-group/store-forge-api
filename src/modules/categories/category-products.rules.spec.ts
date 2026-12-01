import { describe, expect, it } from 'vitest';
import { AppException } from '../../common/app.exception.js';
import { parsePriceBounds } from './category-products.rules.js';

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppException ? e.code : 'other';
  }
  return 'none';
};

describe('parsePriceBounds', () => {
  it('converts decimal text to minor units using the currency digits', () => {
    expect(parsePriceBounds('10', '19.99', 'INR')).toEqual({
      min: 1000,
      max: 1999,
    });
    expect(parsePriceBounds('1500', undefined, 'JPY')).toEqual({
      min: 1500,
      max: undefined,
    });
  });

  it('allows either end alone, and neither', () => {
    expect(parsePriceBounds(undefined, '5', 'USD')).toEqual({
      min: undefined,
      max: 500,
    });
    expect(parsePriceBounds(undefined, undefined, 'USD')).toEqual({
      min: undefined,
      max: undefined,
    });
  });

  it('accepts equal ends (the range is inclusive)', () => {
    expect(parsePriceBounds('9.99', '9.99', 'USD')).toEqual({
      min: 999,
      max: 999,
    });
  });

  it('rejects more decimals than the currency has', () => {
    expect(code(() => parsePriceBounds('1.999', undefined, 'USD'))).toBe(
      'INVALID_AMOUNT',
    );
    expect(code(() => parsePriceBounds(undefined, '10.5', 'JPY'))).toBe(
      'INVALID_AMOUNT',
    );
  });

  it('rejects a lowest price above the highest', () => {
    expect(code(() => parsePriceBounds('20', '10', 'INR'))).toBe(
      'PRICE_RANGE_INVALID',
    );
  });
});
