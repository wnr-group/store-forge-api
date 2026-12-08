import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  OrgScoped,
  RequirePermission,
  TenantWide,
} from '../../common/decorators/decorators.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import {
  BillingPaymentDto,
  InvoiceDetailDto,
  InvoiceDto,
  InvoiceListQueryDto,
  PaymentIntentDto,
  PaymentListQueryDto,
  PaymentVerifiedDto,
  PlanChangeStateDto,
  StartPlanChangeDto,
  SubscriptionCancelledDto,
  SubscriptionIntentDto,
  SubscriptionVerifiedDto,
  TenantBillingDto,
  TenantSubscriptionDto,
  VerifyPaymentDto,
  VerifySubscriptionDto,
} from './billing.dto.js';
import { BillingPaymentsService } from './billing-payments.service.js';
import { BillingService } from './billing.service.js';
import { BillingSubscriptionsService } from './billing-subscriptions.service.js';

const INVOICE = { name: 'id', format: 'uuid', description: 'Invoice id' };
const PAY_LIMIT = { default: { limit: 20, ttl: 60_000 } };
const OWNER_NOTE =
  'Only the Owner of the organization can use this: it is where the organization pays StoreForge for its plan.';

@ApiTags('billing')
@Controller('billing')
@OrgScoped()
@TenantWide()
@RequirePermission('billing:manage')
export class TenantBillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly payments: BillingPaymentsService,
    private readonly subscriptions: BillingSubscriptionsService,
  ) {}

  @Get('overview')
  @ApiEndpoint({
    summary: 'My plan and what I owe',
    description: `Your plan, billing interval, renewal date, open and overdue invoices, and your latest invoices and payments. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: TenantBillingDto,
    message: 'Billing retrieved successfully',
  })
  overview(@CurrentOrg() org: OrgContext) {
    return this.billing.tenantBilling(org.userId, org.tenantId);
  }

  @Get('plan-change')
  @ApiEndpoint({
    summary: 'Can I buy a plan?',
    description: `Whether this organization may buy a plan from the dashboard. Yes for a Free, trialing or expired subscription. A paid plan that is active, a past-due subscription and a cancelled one stay with StoreForge, and \`reason\` says which. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: PlanChangeStateDto,
    message: 'Plan purchase state retrieved successfully',
  })
  planChangeState(@CurrentOrg() org: OrgContext) {
    return this.billing.planChangeState(org.userId, org.tenantId);
  }

  @Post('plan-change')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiEndpoint({
    summary: 'Choose a plan to buy',
    description: `Issues (or reuses) the open invoice for the chosen plan and billing period. The price comes from the plan, never from the request. Nothing about your subscription changes yet: pay the invoice with \`POST /billing/invoices/:id/pay\`, and the plan applies only after the payment is verified on the server. Choosing a different plan replaces the earlier unpaid choice. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    body: StartPlanChangeDto,
    response: InvoiceDto,
    message: 'Plan chosen successfully',
    errors: [400, 404, 409, 429],
  })
  startPlanChange(
    @CurrentOrg() org: OrgContext,
    @Body() dto: StartPlanChangeDto,
  ) {
    return this.billing.startPlanChange(org.userId, org.tenantId, dto);
  }

  @Get('invoices')
  @ApiEndpoint({
    summary: 'My invoices',
    description: `Your organization's invoices, newest first. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: [InvoiceDto],
    paginated: true,
    message: 'Invoices retrieved successfully',
  })
  invoices(@CurrentOrg() org: OrgContext, @Query() q: InvoiceListQueryDto) {
    return this.billing.listInvoices(org.userId, q, org.tenantId);
  }

  @Get('invoices/:id')
  @ApiParam(INVOICE)
  @ApiEndpoint({
    summary: 'View one of my invoices',
    description: `An invoice with its payments. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: InvoiceDetailDto,
    message: 'Invoice retrieved successfully',
    errors: [404],
  })
  invoice(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.billing.getInvoice(org.userId, id, org.tenantId);
  }

  @Get('invoices/:id/download')
  @ApiParam(INVOICE)
  @ApiEndpoint({
    summary: 'Download one of my invoices as a PDF',
    description: `The invoice as a PDF. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: null,
    message: 'Invoice downloaded',
    errors: [404],
  })
  async download(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { number, pdf } = await this.billing.invoicePdf(
      org.userId,
      id,
      org.tenantId,
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${number}.pdf"`,
      'Cache-Control': 'private, no-store',
    });
    return new StreamableFile(pdf);
  }

  @Get('payments')
  @ApiEndpoint({
    summary: 'My payments',
    description: `Your payment attempts, newest first. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: [BillingPaymentDto],
    paginated: true,
    message: 'Payments retrieved successfully',
  })
  paymentsList(@CurrentOrg() org: OrgContext, @Query() q: PaymentListQueryDto) {
    return this.billing.listPayments(org.userId, q, org.tenantId);
  }

  @Post('invoices/:id/pay')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiParam(INVOICE)
  @ApiEndpoint({
    summary: 'Start paying an invoice',
    description: `Prepares an online payment for an open invoice and returns what Razorpay Checkout needs: the order id and StoreForge's PUBLIC key id. Asking twice reuses the same order. The payment only counts after you confirm it with \`POST /billing/payments/verify\` (or Razorpay's own webhook). Answers 503 \`BILLING_PAYMENTS_UNAVAILABLE\` when online payment is not set up. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: PaymentIntentDto,
    message: 'Payment started successfully',
    errors: [404, 409, 429, 503],
  })
  pay(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.startPayment(org, id);
  }

  @Post('payments/verify')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiEndpoint({
    summary: 'Confirm a payment',
    description: `Send what Razorpay Checkout returned. The server checks the signature and then asks Razorpay itself whether the payment really succeeded for this order and amount; what the browser says is never trusted on its own. A paid invoice settles and your subscription is extended. Confirming the same payment again changes nothing. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    body: VerifyPaymentDto,
    response: PaymentVerifiedDto,
    message: 'Payment confirmed successfully',
    errors: [404, 409, 429, 503],
  })
  verify(@CurrentOrg() org: OrgContext, @Body() dto: VerifyPaymentDto) {
    return this.payments.verifyPayment(org, dto);
  }

  @Get('subscription')
  @ApiEndpoint({
    summary: 'My automatic renewal',
    description: `Whether automatic renewal is set up, its status (\`created\`, \`authenticated\`, \`active\`, \`pending\`, \`halted\`, \`cancelled\`), the amount charged each period (GST included), the next charge, how many authorized payments are left, and whether it is time to authorize again. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: TenantSubscriptionDto,
    message: 'Subscription retrieved successfully',
  })
  subscription(@CurrentOrg() org: OrgContext) {
    return this.subscriptions.current(org);
  }

  @Post('subscription')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiEndpoint({
    summary: 'Set up automatic renewal',
    description: `Creates the Razorpay subscription for a plan and returns what Razorpay Checkout needs for the Owner to authorize recurring payments. Nothing is charged or changed by this call: an organization renewing the plan it is on is first charged when the period it already paid for ends. Asking again reuses the same subscription. The plan applies only after Razorpay confirms it. Answers 409 \`ALREADY_AUTOMATIC\` when it is already set up (unless the authorized payments are nearly used up, then it schedules the next authorization). ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    body: StartPlanChangeDto,
    response: SubscriptionIntentDto,
    message: 'Subscription started successfully',
    errors: [400, 404, 409, 429, 503],
  })
  startSubscription(
    @CurrentOrg() org: OrgContext,
    @Body() dto: StartPlanChangeDto,
  ) {
    return this.subscriptions.startForTenant(org, dto);
  }

  @Post('subscription/verify')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiEndpoint({
    summary: 'Confirm the authorization',
    description: `Send what Razorpay Checkout returned. The server checks the signature and then asks Razorpay itself for the subscription's status. This answer only reports it: access and billing periods follow Razorpay's verified events, never this call. Confirming twice changes nothing. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    body: VerifySubscriptionDto,
    response: SubscriptionVerifiedDto,
    message: 'Subscription confirmed successfully',
    errors: [400, 404, 429, 503],
  })
  verifySubscription(
    @CurrentOrg() org: OrgContext,
    @Body() dto: VerifySubscriptionDto,
  ) {
    return this.subscriptions.verify(org.userId, dto);
  }

  @Post('subscription/cancel')
  @HttpCode(200)
  @Throttle(PAY_LIMIT)
  @ApiEndpoint({
    summary: 'Cancel automatic renewal',
    description: `Stops Razorpay charging, at the end of the cycle already paid for. The plan keeps working until then, then access ends (the organization can buy a plan again). Cancelling twice changes nothing. ${OWNER_NOTE}`,
    auth: 'org',
    permission: 'billing:manage (Owner only)',
    response: SubscriptionCancelledDto,
    message: 'Subscription cancelled successfully',
    errors: [404, 409, 429, 503],
  })
  cancelSubscription(@CurrentOrg() org: OrgContext) {
    return this.subscriptions.cancel(org);
  }
}
