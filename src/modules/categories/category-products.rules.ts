import { invalid } from '../../common/app.exception.js';
import { currencyDigits, parseMoney } from '../../common/utils/money.js';

/**
 * The price range of a product list, from the decimal text the client sent (`"19.99"`) to minor units (1999) using the
 * store currency, like product prices on create. Both ends are inclusive and optional.
 */
export function parsePriceBounds(
  minPrice: string | undefined,
  maxPrice: string | undefined,
  currency: string,
): { min?: number; max?: number } {
  const convert = (
    value: string | undefined,
    field: 'min_price' | 'max_price',
  ): number | undefined => {
    if (value === undefined) return undefined;
    const minor = parseMoney(value, currency);
    if (minor === null) {
      const digits = currencyDigits(currency);
      const hint =
        digits === 0 ? 'a whole amount' : `at most ${digits} decimal places`;
      throw invalid(
        `The price must be a valid amount (${hint} for ${currency}).`,
        { [field]: `Use ${hint}.` },
        'INVALID_AMOUNT',
      );
    }
    return minor;
  };
  const min = convert(minPrice, 'min_price');
  const max = convert(maxPrice, 'max_price');
  if (min !== undefined && max !== undefined && min > max)
    throw invalid(
      'The lowest price cannot be higher than the highest price.',
      { min_price: 'Must not be higher than the highest price.' },
      'PRICE_RANGE_INVALID',
    );
  return { min, max };
}
