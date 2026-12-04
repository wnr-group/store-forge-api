import { sql } from 'drizzle-orm';
import type {
  FeatureKey,
  LimitKey,
} from '../../src/common/constants/plan-catalog.js';

/**
 * Starter subscription plans, with how many stores each allows (`stores`). Prices are integer minor units (paise).
 * A limit that is left out is unlimited (`null`). Edit the numbers in the Platform Admin plan editor afterwards: seeding never
 * overwrites a plan that already exists.
 */
export interface PlanSeed {
  code: string;
  name: string;
  description: string;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  trialDays: number;
  sortOrder: number;
  features: FeatureKey[];
  limits: Partial<Record<LimitKey, { soft?: number; hard: number }>>;
}

export const PLAN_SEEDS: PlanSeed[] = [
  {
    code: 'starter',
    name: 'Starter',
    description: 'One store to get selling: the essentials for a new business.',
    monthlyPriceMinor: 99_900,
    yearlyPriceMinor: 999_000,
    trialDays: 14,
    sortOrder: 10,
    features: ['discount_codes', 'online_payments'],
    limits: {
      stores: { hard: 1 },
      products: { soft: 80, hard: 100 },
      staff_accounts: { hard: 1 },
    },
  },
  {
    code: 'growth',
    name: 'Growth',
    description:
      'Up to three stores with marketing tools, analytics and shipping carriers.',
    monthlyPriceMinor: 249_900,
    yearlyPriceMinor: 2_499_000,
    trialDays: 0,
    sortOrder: 20,
    features: [
      'discount_codes',
      'online_payments',
      'abandoned_cart_recovery',
      'marketing_campaigns',
      'google_analytics',
      'meta_pixel',
      'multiple_staff',
      'shipping_integrations',
    ],
    limits: {
      stores: { soft: 2, hard: 3 },
      products: { soft: 800, hard: 1000 },
      staff_accounts: { hard: 5 },
    },
  },
  {
    code: 'business',
    name: 'Business',
    description:
      'Up to ten stores, every feature and a large catalog for growing brands.',
    monthlyPriceMinor: 599_900,
    yearlyPriceMinor: 5_999_000,
    trialDays: 0,
    sortOrder: 30,
    features: [
      'discount_codes',
      'online_payments',
      'abandoned_cart_recovery',
      'marketing_campaigns',
      'advanced_reports',
      'google_analytics',
      'meta_pixel',
      'multiple_staff',
      'shipping_integrations',
    ],
    limits: {
      stores: { soft: 8, hard: 10 },
      products: { soft: 8000, hard: 10000 },
      staff_accounts: { hard: 15 },
    },
  },
];

type Db = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };
const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result)
    ? (result as T[])
    : ((result as { rows?: T[] }).rows ?? []);

/**
 * Inserts the plans that do not exist yet (by code) with their features and limits, in one transaction-free pass per plan.
 * A plan that already exists is left exactly as it is, so prices and limits edited by a Platform Admin are never overwritten.
 * Needs the privileged owner connection: the app role cannot write the plan tables.
 */
export async function seedPlans(
  db: Db,
  seeds: PlanSeed[] = PLAN_SEEDS,
): Promise<{ code: string; created: boolean }[]> {
  const out: { code: string; created: boolean }[] = [];
  for (const p of seeds) {
    const inserted = rowsOf<{ id: string }>(
      await db.execute(sql`
        insert into plans (code, name, description, status, currency, monthly_price_minor, yearly_price_minor, trial_days, sort_order)
        values (${p.code}, ${p.name}, ${p.description}, 'active', 'INR', ${p.monthlyPriceMinor}, ${p.yearlyPriceMinor}, ${p.trialDays}, ${p.sortOrder})
        on conflict (code) do nothing
        returning id`),
    )[0];
    out.push({ code: p.code, created: Boolean(inserted) });
    if (!inserted) continue;
    for (const key of p.features)
      await db.execute(
        sql`insert into plan_features (plan_id, feature_key, enabled) values (${inserted.id}, ${key}, true)`,
      );
    for (const [key, v] of Object.entries(p.limits))
      await db.execute(
        sql`insert into plan_limits (plan_id, limit_key, soft_limit, hard_limit) values (${inserted.id}, ${key}, ${v.soft ?? null}, ${v.hard})`,
      );
  }
  return out;
}
