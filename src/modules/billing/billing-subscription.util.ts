import type { RazorpaySubscription } from '../payments/razorpay.client.js';

type Json = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/**
 * The only shape of a Razorpay subscription that reaches the database: a fixed set of fields, each checked for its type, so nothing else a
 * webhook body carries (card details, notes of other systems) is ever passed on. `notes` keeps only StoreForge's own record id, which is how an
 * event that beats our own bookkeeping is matched to its draft.
 */
export function subscriptionJson(entity: Json): Json {
  const notes =
    entity.notes &&
    typeof entity.notes === 'object' &&
    !Array.isArray(entity.notes)
      ? (entity.notes as Json)
      : {};
  return {
    id: str(entity.id),
    plan_id: str(entity.plan_id),
    status: str(entity.status),
    customer_id: str(entity.customer_id),
    paid_count: num(entity.paid_count),
    current_start: num(entity.current_start),
    current_end: num(entity.current_end),
    charge_at: num(entity.charge_at),
    notes: { storeforgeSubscriptionId: str(notes.storeforgeSubscriptionId) },
  };
}

/** The same shape, from a subscription fetched through the API client. */
export function fetchedSubscriptionJson(s: RazorpaySubscription): Json {
  return {
    id: s.id,
    plan_id: s.planId,
    status: s.status,
    customer_id: s.customerId,
    paid_count: s.paidCount,
    current_start: s.currentStart,
    current_end: s.currentEnd,
    charge_at: s.chargeAt,
    notes: {},
  };
}
