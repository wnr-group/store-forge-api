import { Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import {
  AppException,
  conflict,
  invalid,
  notFound,
} from '../../common/app.exception.js';
import { errorChain } from '../../common/db-errors.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import { DatabaseService, rowsOf } from '../../database/database.service.js';
import { billingSubscriptions } from '../../database/schema/index.js';
import { RazorpayError } from '../payments/razorpay.client.js';
import { verifySubscriptionSignature } from '../payments/razorpay-signature.js';
import { mapBillingError } from './billing.service.js';
import { fetchedSubscriptionJson } from './billing-subscription.util.js';
import type {
  SubscriptionCancelledDto,
  SubscriptionIntentDto,
  SubscriptionVerifiedDto,
  TenantSubscriptionDto,
  VerifySubscriptionDto,
} from './billing.dto.js';
import { PlatformRazorpayService } from './platform-razorpay.service.js';

/** What `billing_subscription_summary` returns for a draft: everything needed to create (or reuse) the Razorpay side. */
type Summary = {
  id: string;
  planId: string;
  planCode: string;
  planName: string;
  billingInterval: 'monthly' | 'yearly';
  currency: string;
  totalMinor: number | string;
  totalCount: number;
  isTrial: boolean;
  startAt: number | null;
  razorpayPlanId: string | null;
  razorpaySubscriptionId: string | null;
  status: string;
  cancelStale?: string[];
};

const MESSAGES: Record<string, string> = {
  already_automatic:
    'Automatic renewal is already set up for this organization.',
  plan_change_not_allowed:
    'This plan cannot be started from the dashboard right now.',
  no_automatic_subscription:
    'There is no automatic renewal to cancel for this organization.',
};

/** Maps the subscription SQL functions' RAISE codes to client-safe errors; anything else goes to the shared billing mapper. */
export function mapSubscriptionError(error: unknown): never {
  if (error instanceof AppException) throw error;
  const msg = errorChain(error);
  if (msg.includes('already_automatic'))
    throw conflict(MESSAGES.already_automatic, undefined, 'ALREADY_AUTOMATIC');
  if (msg.includes('no_automatic_subscription'))
    throw conflict(
      MESSAGES.no_automatic_subscription,
      undefined,
      'NO_AUTOMATIC_SUBSCRIPTION',
    );
  if (msg.includes('plan_change_not_allowed'))
    throw conflict(
      MESSAGES.plan_change_not_allowed,
      undefined,
      'PLAN_CHANGE_NOT_ALLOWED',
    );
  if (msg.includes('interval_unavailable'))
    throw invalid(
      'That billing period is not available for this plan.',
      { interval: 'Choose another billing period' },
      'INTERVAL_UNAVAILABLE',
    );
  if (msg.includes('nothing_to_bill'))
    throw invalid(
      'A free plan has nothing to renew automatically.',
      undefined,
      'PLAN_IS_FREE',
    );
  if (msg.includes('plan_not_found'))
    throw notFound('That plan is not available.', 'PLAN_NOT_FOUND');
  if (msg.includes('order_not_open'))
    throw conflict(
      'That purchase is no longer open. Choose your plan again.',
      undefined,
      'SIGNUP_NOT_OPEN',
    );
  return mapBillingError(error);
}

const signatureInvalid = () =>
  new AppException('VALIDATION', 'The authorization could not be verified.', {
    code: 'SUBSCRIPTION_SIGNATURE_INVALID',
  });

/**
 * Automatic recurring billing: the customer authorizes Razorpay to charge the plan every period. The rules (price, GST, who owns what, what a
 * charge does to a period) live in the `billing_subscription_*` SQL functions; this service sequences them and talks to Razorpay, always
 * outside a transaction. Nothing here grants access: creating a subscription or confirming the customer's authorization only records
 * what Razorpay says, and a period is extended only by a verified charge (billing-webhook.service), never by the browser.
 */
@Injectable()
export class BillingSubscriptionsService {
  private readonly logger = new Logger(BillingSubscriptionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly razorpay: PlatformRazorpayService,
  ) {}

  private intent(s: Summary): SubscriptionIntentDto {
    return {
      subscriptionId: s.razorpaySubscriptionId!,
      keyId: this.razorpay.keyId,
      amountMinor: Number(s.totalMinor),
      currency: s.currency,
      billingInterval: s.billingInterval,
      planName: s.planName,
      firstChargeAt:
        s.startAt === null ? null : new Date(s.startAt * 1000).toISOString(),
      isTrial: s.isTrial,
    };
  }

  /** Creates the Razorpay plan and subscription for a draft, once. Safe to call again: it reuses what already exists. */
  private async ensureRazorpay(draft: Summary): Promise<Summary> {
    // Anything the draft replaced is cancelled at Razorpay (best effort: it was never authorized, so it can charge nothing).
    for (const id of draft.cancelStale ?? [])
      await this.razorpay.cancelSubscription(id, false).catch(() => {
        this.logger.warn('could not cancel a replaced subscription');
      });
    if (draft.razorpaySubscriptionId) return draft;

    let planId = draft.razorpayPlanId;
    if (!planId) {
      const plan = await this.razorpay.createPlan({
        period: draft.billingInterval,
        amountMinor: Number(draft.totalMinor),
        currency: draft.currency,
        name: `${draft.planName} (${draft.billingInterval})`,
        notes: { planCode: draft.planCode },
      });
      planId = await this.db.withPublic(
        async (tx) =>
          rowsOf<{ r: string }>(
            await tx.execute(
              sql`select public.billing_subscription_plan_attach(${draft.planId}::uuid, ${draft.billingInterval},
                ${Number(draft.totalMinor)}::bigint, ${draft.currency}, ${plan.id}) as r`,
            ),
          )[0].r,
      );
    }
    const created = await this.razorpay.createSubscription({
      planId,
      totalCount: draft.totalCount,
      startAt: draft.startAt ?? undefined,
      notes: { storeforgeSubscriptionId: draft.id },
    });
    const attached = await this.db.withPublic(
      async (tx) =>
        rowsOf<{ r: Summary }>(
          await tx.execute(
            sql`select public.billing_subscription_attach(${draft.id}::uuid, ${planId}, ${created.id}, ${created.status}) as r`,
          ),
        )[0].r,
    );
    if (attached.razorpaySubscriptionId !== created.id)
      // Another request attached its own first: ours is an unused duplicate.
      await this.razorpay.cancelSubscription(created.id, false).catch(() => {
        this.logger.warn('could not cancel a duplicate subscription');
      });
    return attached;
  }

  /** An existing organization's Owner opts in to automatic renewal, or buys a plan that way. */
  async startForTenant(
    org: OrgContext,
    input: { planCode: string; interval: 'monthly' | 'yearly' },
  ): Promise<SubscriptionIntentDto> {
    this.razorpay.credentials(); // fail early, before touching anything, when payments are not set up
    let draft: Summary;
    try {
      draft = await this.db.withUser(
        org.userId,
        async (tx) =>
          rowsOf<{ r: Summary }>(
            await tx.execute(
              sql`select public.billing_subscription_begin(${org.tenantId}::uuid, ${input.planCode}, ${input.interval}) as r`,
            ),
          )[0].r,
      );
    } catch (error) {
      return mapSubscriptionError(error);
    }
    try {
      return this.intent(await this.ensureRazorpay(draft));
    } catch (error) {
      return mapSubscriptionError(error);
    }
  }

  /** A visitor with no organization yet buys a plan with a subscription (see `signup_subscription_begin`). */
  async startForSignup(
    userId: string,
    signupId: string,
  ): Promise<SubscriptionIntentDto> {
    this.razorpay.credentials();
    let draft: Summary;
    try {
      draft = await this.db.withUser(
        userId,
        async (tx) =>
          rowsOf<{ r: Summary }>(
            await tx.execute(
              sql`select public.signup_subscription_begin(${signupId}::uuid) as r`,
            ),
          )[0].r,
      );
    } catch (error) {
      return mapSubscriptionError(error);
    }
    try {
      return this.intent(await this.ensureRazorpay(draft));
    } catch (error) {
      return mapSubscriptionError(error);
    }
  }

  /**
   * The customer finished Razorpay Checkout. The signature is checked, then Razorpay is asked what the subscription really is and that is
   * recorded. This answer never grants anything: the plan applies when Razorpay's verified events (or this same lookup) show the
   * authorization or the first charge, and a period is extended only by a verified charge.
   */
  async verify(
    userId: string,
    v: VerifySubscriptionDto,
  ): Promise<SubscriptionVerifiedDto> {
    this.razorpay.credentials();
    // The subscription must be this person's own (row level security) before anything is sent to Razorpay.
    const own = await this.db.withUser(userId, async (tx) => {
      const [r] = await tx
        .select({ id: billingSubscriptions.id })
        .from(billingSubscriptions)
        .where(
          eq(
            billingSubscriptions.razorpaySubscriptionId,
            v.razorpaySubscriptionId,
          ),
        );
      return r;
    });
    if (!own)
      throw notFound(
        'That subscription was not found.',
        'SUBSCRIPTION_NOT_FOUND',
      );
    if (
      !verifySubscriptionSignature(
        v.razorpayPaymentId,
        v.razorpaySubscriptionId,
        v.razorpaySignature,
        this.razorpay.keySecret(),
      )
    )
      throw signatureInvalid();
    return { status: await this.sync(v.razorpaySubscriptionId) };
  }

  /** Asks Razorpay for a subscription and records its status. The time is taken BEFORE asking, so a newer webhook is never overwritten. */
  async sync(razorpaySubscriptionId: string): Promise<string> {
    const asked = new Date();
    const fetched = await this.razorpay.fetchSubscription(
      razorpaySubscriptionId,
    );
    try {
      await this.db.withPublic(async (tx) => {
        await tx.execute(
          sql`select public.billing_subscription_apply_event('sync', ${asked.toISOString()}::timestamptz,
            ${JSON.stringify(fetchedSubscriptionJson(fetched))}::jsonb, null)`,
        );
      });
    } catch (error) {
      return mapSubscriptionError(error);
    }
    return fetched.status;
  }

  /** The Owner's view: status, next charge, what is left of the authorized payments. Razorpay's own ids are not part of it. */
  async current(org: OrgContext): Promise<TenantSubscriptionDto> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.db.withUser(
        org.userId,
        async (tx) =>
          rowsOf<{ r: Record<string, unknown> }>(
            await tx.execute(
              sql`select public.billing_subscription_current(${org.tenantId}::uuid) as r`,
            ),
          )[0].r,
      );
    } catch (error) {
      return mapSubscriptionError(error);
    }
    if (raw.exists !== true) return { exists: false };
    const iso = (v: unknown) =>
      typeof v === 'string' ? new Date(v).toISOString() : null;
    return {
      exists: true,
      status: raw.status as string,
      planCode: raw.planCode as string,
      planName: raw.planName as string,
      billingInterval: raw.billingInterval as string,
      currency: raw.currency as string,
      totalMinor: Number(raw.totalMinor),
      subtotalMinor: Number(raw.subtotalMinor),
      taxMinor: Number(raw.taxMinor),
      taxRateBps: Number(raw.taxRateBps),
      isTrial: raw.isTrial === true,
      nextChargeAt: iso(raw.nextChargeAt),
      currentEnd: iso(raw.currentEnd),
      paidCount: Number(raw.paidCount),
      remainingCount: Number(raw.remainingCount),
      reauthorizeDue: raw.reauthorizeDue === true,
      cancelRequestedAt: iso(raw.cancelRequestedAt),
      failureDescription: (raw.failureDescription as string | null) ?? null,
    };
  }

  /**
   * Stops automatic renewal: Razorpay first (so nothing more is charged), then our record. What the customer paid for stays usable until the
   * end of the paid period. A subscription that is running is cancelled at the end of its cycle; one that never started, immediately.
   */
  async cancel(org: OrgContext): Promise<SubscriptionCancelledDto> {
    this.razorpay.credentials();
    let ids: string[];
    try {
      ids = await this.db.withUser(
        org.userId,
        async (tx) =>
          rowsOf<{ r: { razorpaySubscriptionIds: string[] } }>(
            await tx.execute(
              sql`select public.billing_subscription_cancel_target(${org.tenantId}::uuid) as r`,
            ),
          )[0].r.razorpaySubscriptionIds,
      );
    } catch (error) {
      return mapSubscriptionError(error);
    }
    for (const id of ids) {
      const current = await this.razorpay.fetchSubscription(id);
      if (['cancelled', 'completed', 'expired'].includes(current.status))
        continue;
      // A failure here must NOT be recorded as cancelled: it propagates and the Owner sees that nothing changed.
      await this.razorpay.cancelSubscription(id, current.status === 'active');
    }
    try {
      const r = await this.db.withUser(
        org.userId,
        async (tx) =>
          rowsOf<{ r: { cancelRequestedAt: string | null } }>(
            await tx.execute(
              sql`select public.billing_subscription_mark_cancel(${org.tenantId}::uuid) as r`,
            ),
          )[0].r,
      );
      return {
        cancelRequestedAt: r.cancelRequestedAt
          ? new Date(r.cancelRequestedAt).toISOString()
          : null,
      };
    } catch (error) {
      return mapSubscriptionError(error);
    }
  }

  /**
   * The safety net for a webhook that never arrived: asks Razorpay about subscriptions whose last news is old and records the answer. A
   * bounded amount per run; one failing subscription never stops the others. Safe to run again at any time.
   */
  async reconcileStale(limit = 25): Promise<number> {
    if (!this.razorpay.configured) return 0;
    const ids = await this.db.withPublic(
      async (tx) =>
        rowsOf<{ r: string[] }>(
          await tx.execute(
            sql`select public.billing_subscription_stale(${limit}::integer) as r`,
          ),
        )[0].r,
    );
    let checked = 0;
    for (const id of ids) {
      try {
        await this.sync(id);
        checked += 1;
      } catch (error) {
        this.logger.warn(
          `could not reconcile a subscription: ${error instanceof RazorpayError ? error.kind : 'error'}`,
        );
      }
    }
    return checked;
  }
}
