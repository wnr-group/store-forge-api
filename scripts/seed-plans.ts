/**
 * Adds the starter subscription plans (Starter, Growth, Business, each with a store limit): `npm run db:seed:plans`.
 *
 * Safe to run any time: a plan that already exists (same code) is left untouched, so edits made in the Platform Admin plan editor
 * are never overwritten. Needs DIRECT_URL (the privileged owner connection: the API's own role cannot write the plan tables) and
 * migration 0081 applied (it makes `stores` a counted limit). Edit prices and limits in the plan editor afterwards.
 */
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { PLAN_SEEDS, seedPlans } from './lib/plan-seed.js';

const url = process.env.DIRECT_URL;
if (!url) {
  console.error('DIRECT_URL is required.');
  process.exit(2);
}
const client = postgres(url, { prepare: false, max: 1, ssl: 'require' });
try {
  const result = await seedPlans(drizzle(client), PLAN_SEEDS);
  for (const r of result)
    console.log(
      `${r.code}: ${r.created ? 'created' : 'already exists, left unchanged'}`,
    );
} finally {
  await client.end();
}
