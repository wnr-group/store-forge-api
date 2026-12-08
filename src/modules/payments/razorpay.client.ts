import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';

/**
 * The ONLY place that talks to Razorpay. It uses Razorpay's REST API directly (no SDK), with the tenant's own Key ID and Key
 * Secret passed per call and never stored on the instance, never logged and never put in an error message.
 *
 * Timeouts: every request is cut off after `timeoutMs`. Retries: only requests that cannot change anything (GET) are retried,
 * and only for network failures, 429 and 5xx. Creating an order or capturing a payment is NEVER retried automatically, because
 * a retry after an unseen success could create a second order or capture twice; those failures are surfaced instead.
 */
export const RAZORPAY_FETCH = Symbol('RAZORPAY_FETCH');
export const RAZORPAY_TIMINGS = Symbol('RAZORPAY_TIMINGS');

export interface RazorpayTimings {
  timeoutMs: number;
  retryDelayMs: number;
}
export const RAZORPAY_BASE_URL = 'https://api.razorpay.com';

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

export type RazorpayErrorKind =
  /** Razorpay refused the Key ID / Key Secret (HTTP 401). */
  | 'auth'
  /** Razorpay understood the request and said no (HTTP 400/404/422...). */
  | 'rejected'
  /** Network failure, timeout, 429 or 5xx: nothing is known about the outcome. */
  | 'unavailable'
  /** Razorpay answered with something that is not the documented shape. */
  | 'invalid_response';

export class RazorpayError extends Error {
  constructor(
    readonly kind: RazorpayErrorKind,
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'RazorpayError';
  }
}

export interface RazorpayOrder {
  id: string;
  amountMinor: number;
  currency: string;
  status: string;
}

export interface RazorpayPayment {
  id: string;
  orderId: string | null;
  amountMinor: number;
  currency: string;
  /** created | authorized | captured | refunded | failed */
  status: string;
  method: string | null;
  errorCode: string | null;
  errorDescription: string | null;
}

export interface RazorpayRefund {
  id: string;
  paymentId: string | null;
  amountMinor: number;
  currency: string;
  /** pending | processed | failed */
  status: string;
  /** Our own refund id, sent when the refund was created. */
  receipt: string | null;
}

export interface RazorpayPlan {
  id: string;
  period: string;
  interval: number;
  amountMinor: number;
  currency: string;
}

export interface RazorpaySubscription {
  id: string;
  planId: string;
  /** created | authenticated | active | pending | halted | cancelled | completed | expired | paused */
  status: string;
  customerId: string | null;
  paidCount: number;
  totalCount: number;
  /** Unix seconds of the next charge, when Razorpay has scheduled one. */
  chargeAt: number | null;
  startAt: number | null;
  currentStart: number | null;
  currentEnd: number | null;
  endAt: number | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

@Injectable()
export class RazorpayClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;

  constructor(
    @Optional() @Inject(RAZORPAY_FETCH) fetchImpl?: typeof fetch,
    @Optional() config?: ConfigService<AppConfig, true>,
    @Optional() @Inject(RAZORPAY_TIMINGS) timings?: RazorpayTimings,
  ) {
    this.timeoutMs = timings?.timeoutMs ?? 10_000;
    this.retryDelayMs = timings?.retryDelayMs ?? 250;
    this.fetchImpl = fetchImpl ?? ((...a) => fetch(...a));
    this.baseUrl =
      config?.get('razorpay', { infer: true })?.apiBaseUrl ?? RAZORPAY_BASE_URL;
  }

  /** Proves the Key ID and Key Secret work, without creating anything: lists at most one order. */
  async validateCredentials(creds: RazorpayCredentials): Promise<void> {
    await this.request(creds, 'GET', '/v1/orders?count=1', undefined, true);
  }

  async createOrder(
    creds: RazorpayCredentials,
    input: {
      amountMinor: number;
      currency: string;
      receipt: string;
      notes?: Record<string, string>;
    },
  ): Promise<RazorpayOrder> {
    const body = await this.request(creds, 'POST', '/v1/orders', {
      amount: input.amountMinor,
      currency: input.currency,
      receipt: input.receipt.slice(0, 40),
      notes: input.notes ?? {},
    });
    const id = str(body.id);
    if (!id || typeof body.amount !== 'number' || !str(body.currency))
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay order response.',
      );
    return {
      id,
      amountMinor: body.amount,
      currency: str(body.currency)!,
      status: str(body.status) ?? 'created',
    };
  }

  async fetchPayment(
    creds: RazorpayCredentials,
    paymentId: string,
  ): Promise<RazorpayPayment> {
    return this.toPayment(
      await this.request(
        creds,
        'GET',
        `/v1/payments/${encodeURIComponent(paymentId)}`,
        undefined,
        true,
      ),
    );
  }

  async capturePayment(
    creds: RazorpayCredentials,
    paymentId: string,
    amountMinor: number,
    currency: string,
  ): Promise<RazorpayPayment> {
    return this.toPayment(
      await this.request(
        creds,
        'POST',
        `/v1/payments/${encodeURIComponent(paymentId)}/capture`,
        { amount: amountMinor, currency },
      ),
    );
  }

  /** Every payment attempt made against a Razorpay order (used to find a payment the browser never confirmed). */
  async fetchOrderPayments(
    creds: RazorpayCredentials,
    razorpayOrderId: string,
  ): Promise<RazorpayPayment[]> {
    const body = await this.request(
      creds,
      'GET',
      `/v1/orders/${encodeURIComponent(razorpayOrderId)}/payments`,
      undefined,
      true,
    );
    return this.items(body).map((p) => this.toPayment(p));
  }

  /**
   * Starts a refund. NEVER retried automatically: after an unclear failure the caller looks the refund up by its `receipt`
   * (fetchRefunds) before deciding whether to send it again.
   */
  async createRefund(
    creds: RazorpayCredentials,
    paymentId: string,
    input: { amountMinor: number; receipt: string; reason?: string },
  ): Promise<RazorpayRefund> {
    return this.toRefund(
      await this.request(
        creds,
        'POST',
        `/v1/payments/${encodeURIComponent(paymentId)}/refund`,
        {
          amount: input.amountMinor,
          speed: 'normal',
          receipt: input.receipt,
          notes: input.reason ? { reason: input.reason.slice(0, 200) } : {},
        },
      ),
    );
  }

  async fetchRefunds(
    creds: RazorpayCredentials,
    paymentId: string,
  ): Promise<RazorpayRefund[]> {
    const body = await this.request(
      creds,
      'GET',
      `/v1/payments/${encodeURIComponent(paymentId)}/refunds?count=100`,
      undefined,
      true,
    );
    return this.items(body).map((r) => this.toRefund(r));
  }

  async fetchRefund(
    creds: RazorpayCredentials,
    refundId: string,
  ): Promise<RazorpayRefund> {
    return this.toRefund(
      await this.request(
        creds,
        'GET',
        `/v1/refunds/${encodeURIComponent(refundId)}`,
        undefined,
        true,
      ),
    );
  }

  /**
   * A Razorpay plan is immutable (amount and period cannot be edited), so a price change means a NEW plan. Never retried: a retry
   * after an unseen success would leave a second, orphaned plan.
   */
  async createPlan(
    creds: RazorpayCredentials,
    input: {
      period: 'monthly' | 'yearly';
      amountMinor: number;
      currency: string;
      name: string;
      notes?: Record<string, string>;
    },
  ): Promise<RazorpayPlan> {
    const body = await this.request(creds, 'POST', '/v1/plans', {
      period: input.period,
      interval: 1,
      item: {
        name: input.name.slice(0, 100),
        amount: input.amountMinor,
        currency: input.currency,
      },
      notes: input.notes ?? {},
    });
    const id = str(body.id);
    const item = (body.item ?? {}) as Json;
    if (!id || typeof item.amount !== 'number')
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay plan response.',
      );
    return {
      id,
      period: str(body.period) ?? input.period,
      interval: num(body.interval) ?? 1,
      amountMinor: item.amount,
      currency: str(item.currency) ?? input.currency,
    };
  }

  /**
   * Creates a subscription that the customer then authorizes in Checkout. `startAt` (unix seconds, in the future) delays the first
   * regular charge, which is how a trial works: only the small refundable authorization is taken until then. Never retried.
   */
  async createSubscription(
    creds: RazorpayCredentials,
    input: {
      planId: string;
      totalCount: number;
      startAt?: number;
      notes?: Record<string, string>;
    },
  ): Promise<RazorpaySubscription> {
    return this.toSubscription(
      await this.request(creds, 'POST', '/v1/subscriptions', {
        plan_id: input.planId,
        total_count: input.totalCount,
        quantity: 1,
        customer_notify: true,
        ...(input.startAt ? { start_at: input.startAt } : {}),
        notes: input.notes ?? {},
      }),
    );
  }

  async fetchSubscription(
    creds: RazorpayCredentials,
    subscriptionId: string,
  ): Promise<RazorpaySubscription> {
    return this.toSubscription(
      await this.request(
        creds,
        'GET',
        `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
        undefined,
        true,
      ),
    );
  }

  /** `atCycleEnd` keeps what the customer already paid for: Razorpay stops charging after the current cycle. */
  async cancelSubscription(
    creds: RazorpayCredentials,
    subscriptionId: string,
    atCycleEnd: boolean,
  ): Promise<RazorpaySubscription> {
    return this.toSubscription(
      await this.request(
        creds,
        'POST',
        `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
        { cancel_at_cycle_end: atCycleEnd ? 1 : 0 },
      ),
    );
  }

  toSubscription(body: Json): RazorpaySubscription {
    const id = str(body.id);
    const planId = str(body.plan_id);
    const status = str(body.status);
    if (!id || !planId || !status)
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay subscription response.',
      );
    return {
      id,
      planId,
      status,
      customerId: str(body.customer_id),
      paidCount: num(body.paid_count) ?? 0,
      totalCount: num(body.total_count) ?? 0,
      chargeAt: num(body.charge_at),
      startAt: num(body.start_at),
      currentStart: num(body.current_start),
      currentEnd: num(body.current_end),
      endAt: num(body.end_at),
    };
  }

  private items(body: Json): Json[] {
    if (!Array.isArray(body.items))
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay list response.',
      );
    return body.items as Json[];
  }

  toRefund(body: Json): RazorpayRefund {
    const id = str(body.id);
    const status = str(body.status);
    if (!id || !status || typeof body.amount !== 'number')
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay refund response.',
      );
    return {
      id,
      paymentId: str(body.payment_id),
      amountMinor: body.amount,
      currency: str(body.currency) ?? 'INR',
      status,
      receipt: str(body.receipt),
    };
  }

  toPayment(body: Json): RazorpayPayment {
    const id = str(body.id);
    const status = str(body.status);
    if (!id || !status || typeof body.amount !== 'number')
      throw new RazorpayError(
        'invalid_response',
        'Unexpected Razorpay payment response.',
      );
    return {
      id,
      orderId: str(body.order_id),
      amountMinor: body.amount,
      currency: str(body.currency) ?? 'INR',
      status,
      method: str(body.method),
      errorCode: str(body.error_code),
      errorDescription: str(body.error_description),
    };
  }

  private async request(
    creds: RazorpayCredentials,
    method: 'GET' | 'POST',
    path: string,
    payload?: Json,
    retryable = false,
  ): Promise<Json> {
    const attempts = retryable ? 3 : 1;
    const authorization = `Basic ${Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64')}`;
    let last: RazorpayError | undefined;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0)
        await new Promise((r) =>
          setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)),
        );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: authorization,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: payload ? JSON.stringify(payload) : undefined,
          signal: controller.signal,
        });
        const text = await res.text();
        let body: Json = {};
        try {
          body = text ? (JSON.parse(text) as Json) : {};
        } catch {
          if (res.ok)
            throw new RazorpayError(
              'invalid_response',
              'Razorpay sent an unreadable response.',
              res.status,
            );
        }
        if (res.ok) return body;
        const error = (body.error ?? {}) as Json;
        const description = (
          str(error.description) ?? 'Razorpay rejected the request.'
        ).slice(0, 200);
        if (res.status === 401)
          throw new RazorpayError(
            'auth',
            'Razorpay rejected the Key ID or Key Secret.',
            401,
            str(error.code) ?? undefined,
          );
        if (res.status === 429 || res.status >= 500)
          throw new RazorpayError(
            'unavailable',
            'Razorpay is temporarily unavailable.',
            res.status,
          );
        throw new RazorpayError(
          'rejected',
          description,
          res.status,
          str(error.code) ?? undefined,
        );
      } catch (error) {
        if (error instanceof RazorpayError) {
          if (error.kind !== 'unavailable') throw error;
          last = error;
        } else {
          // Abort (timeout) or a network error: the message could contain the URL, so it is not kept.
          last = new RazorpayError('unavailable', 'Could not reach Razorpay.');
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw last ?? new RazorpayError('unavailable', 'Could not reach Razorpay.');
  }
}
