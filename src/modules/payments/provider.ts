import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { env } from '../../config/env';
import { ApiError } from '../../utils/errors';

export interface CardInfo {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  wallet?: string | null;
}

export interface ConnectedAccountInfo {
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  requirementsDue: string[];
  disabledReason?: string | null;
  externalAccount?: { type: 'bank_account' | 'card'; bankName?: string; last4?: string; currency?: string } | null;
}

export interface PaymentMethodDetails {
  chargeId?: string;
  method?: { type: string; brand?: string; last4?: string; wallet?: string };
}

export type ProviderEvent = { id: string; type: string; account?: string | null; data: { object: unknown } };

/**
 * Everything the app needs from the payment processor. "stripe" is the real implementation;
 * "mock" lets the mobile team build the full flow locally without moving money.
 */
export interface PaymentsProvider {
  readonly name: 'stripe' | 'mock';
  ensureCustomer(user: { id: string; email?: string; fullName: string; stripeCustomerId?: string }): Promise<string>;
  createPaymentIntent(input: {
    amountCents: number;
    customerId: string;
    description: string;
    metadata: Record<string, string>;
    transferGroup: string;
    idempotencyKey: string;
  }): Promise<{ id: string; clientSecret: string }>;
  createEphemeralKey(customerId: string): Promise<string | null>;
  cancelPaymentIntent(id: string): Promise<void>;
  getPaymentDetails(paymentIntentId: string): Promise<PaymentMethodDetails>;
  refund(input: {
    paymentIntentId: string;
    amountCents: number;
    idempotencyKey: string;
    metadata: Record<string, string>;
  }): Promise<{ id: string; status: string }>;
  createSetupIntent(customerId: string): Promise<{ clientSecret: string }>;
  listCards(customerId: string): Promise<{ cards: CardInfo[]; defaultId: string | null }>;
  setDefaultCard(customerId: string, paymentMethodId: string): Promise<void>;
  detachCard(customerId: string, paymentMethodId: string): Promise<void>;

  createConnectedAccount(input: { userId: string; email?: string; businessType: 'individual' | 'company' }): Promise<string>;
  createOnboardingLink(accountId: string): Promise<string>;
  getAccount(accountId: string): Promise<ConnectedAccountInfo>;
  getAccountBalance(accountId: string): Promise<{ availableCents: number; pendingCents: number }>;
  createTransfer(input: {
    amountCents: number;
    destination: string;
    transferGroup: string;
    sourceChargeId?: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  }): Promise<{ id: string }>;
  reverseTransfer(transferId: string, amountCents: number, idempotencyKey: string): Promise<void>;
  updatePayoutSchedule(
    accountId: string,
    schedule: { interval: 'daily' | 'weekly' | 'monthly'; weeklyAnchor?: string; monthlyAnchor?: number },
  ): Promise<void>;
  constructEvent(rawBody: Buffer, signature: string, secret: string): ProviderEvent;
}

// ─── Stripe ─────────────────────────────────────────────────────

class StripeProvider implements PaymentsProvider {
  readonly name = 'stripe' as const;
  private stripe = new Stripe(env.STRIPE_SECRET_KEY!, { maxNetworkRetries: 2 });

  async ensureCustomer(user: { id: string; email?: string; fullName: string; stripeCustomerId?: string }) {
    if (user.stripeCustomerId) return user.stripeCustomerId;
    const customer = await this.stripe.customers.create(
      { email: user.email, name: user.fullName, metadata: { userId: user.id } },
      { idempotencyKey: `customer-${user.id}` },
    );
    return customer.id;
  }

  async createPaymentIntent(input: Parameters<PaymentsProvider['createPaymentIntent']>[0]) {
    const pi = await this.stripe.paymentIntents.create(
      {
        amount: input.amountCents,
        currency: 'usd',
        customer: input.customerId,
        description: input.description,
        metadata: input.metadata,
        transfer_group: input.transferGroup,
        automatic_payment_methods: { enabled: true },
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: pi.id, clientSecret: pi.client_secret! };
  }

  async createEphemeralKey(customerId: string) {
    const key = await this.stripe.ephemeralKeys.create({ customer: customerId }, { apiVersion: env.STRIPE_MOBILE_API_VERSION });
    return key.secret ?? null;
  }

  async cancelPaymentIntent(id: string) {
    try {
      await this.stripe.paymentIntents.cancel(id);
    } catch {
      // already succeeded / cancelled
    }
  }

  async getPaymentDetails(paymentIntentId: string): Promise<PaymentMethodDetails> {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const charge = pi.latest_charge as Stripe.Charge | null;
    const details = charge?.payment_method_details;
    if (!charge || !details) return {};
    if (details.card) {
      return {
        chargeId: charge.id,
        method: {
          type: details.card.wallet?.type === 'apple_pay' ? 'apple_pay' : 'card',
          brand: details.card.brand ?? undefined,
          last4: details.card.last4 ?? undefined,
          wallet: details.card.wallet?.type ?? undefined,
        },
      };
    }
    if (details.us_bank_account)
      return {
        chargeId: charge.id,
        method: { type: 'bank', brand: details.us_bank_account.bank_name ?? undefined, last4: details.us_bank_account.last4 ?? undefined },
      };
    return { chargeId: charge.id, method: { type: details.type } };
  }

  async refund(input: Parameters<PaymentsProvider['refund']>[0]) {
    const refund = await this.stripe.refunds.create(
      { payment_intent: input.paymentIntentId, amount: input.amountCents, metadata: input.metadata },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: refund.id, status: refund.status ?? 'pending' };
  }

  async createSetupIntent(customerId: string) {
    const si = await this.stripe.setupIntents.create({ customer: customerId, automatic_payment_methods: { enabled: true } });
    return { clientSecret: si.client_secret! };
  }

  async listCards(customerId: string) {
    const [methods, customer] = await Promise.all([
      this.stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 20 }),
      this.stripe.customers.retrieve(customerId),
    ]);
    const defaultPm =
      !customer.deleted && customer.invoice_settings?.default_payment_method
        ? String(
            typeof customer.invoice_settings.default_payment_method === 'string'
              ? customer.invoice_settings.default_payment_method
              : customer.invoice_settings.default_payment_method.id,
          )
        : null;
    return {
      defaultId: defaultPm,
      cards: methods.data.map((pm) => ({
        id: pm.id,
        brand: pm.card?.brand ?? 'card',
        last4: pm.card?.last4 ?? '',
        expMonth: pm.card?.exp_month ?? 0,
        expYear: pm.card?.exp_year ?? 0,
        wallet: pm.card?.wallet?.type ?? null,
      })),
    };
  }

  async setDefaultCard(customerId: string, paymentMethodId: string) {
    await this.stripe.customers.update(customerId, { invoice_settings: { default_payment_method: paymentMethodId } });
  }

  async detachCard(customerId: string, paymentMethodId: string) {
    const pm = await this.stripe.paymentMethods.retrieve(paymentMethodId);
    if (pm.customer !== customerId) throw ApiError.notFound('Payment method not found');
    await this.stripe.paymentMethods.detach(paymentMethodId);
  }

  async createConnectedAccount(input: { userId: string; email?: string; businessType: 'individual' | 'company' }) {
    const account = await this.stripe.accounts.create(
      {
        type: 'express',
        country: 'US',
        email: input.email,
        business_type: input.businessType,
        capabilities: { transfers: { requested: true } },
        business_profile: { mcc: '7538', product_description: 'Remote vehicle repair advice via Pocket Wrench' },
        settings: { payouts: { schedule: { interval: 'weekly', weekly_anchor: 'monday' } } },
        metadata: { userId: input.userId },
      },
      { idempotencyKey: `connect-${input.userId}-${input.businessType}` },
    );
    return account.id;
  }

  async createOnboardingLink(accountId: string) {
    const link = await this.stripe.accountLinks.create({
      account: accountId,
      type: 'account_onboarding',
      return_url: env.STRIPE_CONNECT_RETURN_URL,
      refresh_url: env.STRIPE_CONNECT_REFRESH_URL,
    });
    return link.url;
  }

  async getAccount(accountId: string): Promise<ConnectedAccountInfo> {
    const account = await this.stripe.accounts.retrieve(accountId);
    const ext = account.external_accounts?.data?.[0];
    return {
      payoutsEnabled: Boolean(account.payouts_enabled),
      detailsSubmitted: Boolean(account.details_submitted),
      requirementsDue: [...(account.requirements?.currently_due ?? []), ...(account.requirements?.past_due ?? [])],
      disabledReason: account.requirements?.disabled_reason ?? null,
      externalAccount: ext
        ? ext.object === 'bank_account'
          ? { type: 'bank_account', bankName: ext.bank_name ?? undefined, last4: ext.last4, currency: ext.currency }
          : { type: 'card', bankName: (ext as Stripe.Card).brand, last4: ext.last4 ?? undefined, currency: ext.currency ?? undefined }
        : null,
    };
  }

  async getAccountBalance(accountId: string) {
    const balance = await this.stripe.balance.retrieve({}, { stripeAccount: accountId });
    const sum = (items: { amount: number; currency: string }[]) =>
      items.filter((i) => i.currency === 'usd').reduce((s, i) => s + i.amount, 0);
    return { availableCents: sum(balance.available), pendingCents: sum(balance.pending) };
  }

  async createTransfer(input: Parameters<PaymentsProvider['createTransfer']>[0]) {
    const transfer = await this.stripe.transfers.create(
      {
        amount: input.amountCents,
        currency: 'usd',
        destination: input.destination,
        transfer_group: input.transferGroup,
        ...(input.sourceChargeId ? { source_transaction: input.sourceChargeId } : {}),
        metadata: input.metadata,
      },
      { idempotencyKey: input.idempotencyKey },
    );
    return { id: transfer.id };
  }

  async reverseTransfer(transferId: string, amountCents: number, idempotencyKey: string) {
    await this.stripe.transfers.createReversal(transferId, { amount: amountCents }, { idempotencyKey });
  }

  async updatePayoutSchedule(
    accountId: string,
    schedule: { interval: 'daily' | 'weekly' | 'monthly'; weeklyAnchor?: string; monthlyAnchor?: number },
  ) {
    await this.stripe.accounts.update(accountId, {
      settings: {
        payouts: {
          schedule: {
            interval: schedule.interval,
            ...(schedule.interval === 'weekly'
              ? { weekly_anchor: (schedule.weeklyAnchor ?? 'monday') as Stripe.AccountUpdateParams.Settings.Payouts.Schedule.WeeklyAnchor }
              : {}),
            ...(schedule.interval === 'monthly' ? { monthly_anchor: schedule.monthlyAnchor ?? 1 } : {}),
          },
        },
      },
    });
  }

  constructEvent(rawBody: Buffer, signature: string, secret: string): ProviderEvent {
    return this.stripe.webhooks.constructEvent(rawBody, signature, secret) as unknown as ProviderEvent;
  }
}

// ─── Mock (development / tests) ─────────────────────────────────

class MockProvider implements PaymentsProvider {
  readonly name = 'mock' as const;
  private cards = new Map<string, CardInfo[]>();
  private defaults = new Map<string, string>();

  async ensureCustomer(user: { id: string; stripeCustomerId?: string }) {
    return user.stripeCustomerId ?? `cus_mock_${user.id}`;
  }
  async createPaymentIntent() {
    const id = `pi_mock_${randomUUID().replace(/-/g, '')}`;
    return { id, clientSecret: `${id}_secret_mock` };
  }
  async createEphemeralKey() {
    return 'ek_mock';
  }
  async cancelPaymentIntent() {}
  async getPaymentDetails(paymentIntentId: string) {
    return { chargeId: `ch_mock_${paymentIntentId.slice(-8)}`, method: { type: 'card', brand: 'visa', last4: '4242' } };
  }
  async refund() {
    return { id: `re_mock_${randomUUID().slice(0, 8)}`, status: 'succeeded' };
  }
  async createSetupIntent(customerId: string) {
    // Simulate the card being saved right away.
    const list = this.cards.get(customerId) ?? [];
    const card = { id: `pm_mock_${randomUUID().slice(0, 8)}`, brand: 'visa', last4: '4242', expMonth: 8, expYear: 2028 };
    list.push(card);
    this.cards.set(customerId, list);
    if (!this.defaults.has(customerId)) this.defaults.set(customerId, card.id);
    return { clientSecret: 'seti_mock_secret' };
  }
  async listCards(customerId: string) {
    return { cards: this.cards.get(customerId) ?? [], defaultId: this.defaults.get(customerId) ?? null };
  }
  async setDefaultCard(customerId: string, paymentMethodId: string) {
    if (!(this.cards.get(customerId) ?? []).some((c) => c.id === paymentMethodId))
      throw ApiError.notFound('Payment method not found');
    this.defaults.set(customerId, paymentMethodId);
  }
  async detachCard(customerId: string, paymentMethodId: string) {
    const list = (this.cards.get(customerId) ?? []).filter((c) => c.id !== paymentMethodId);
    this.cards.set(customerId, list);
    if (this.defaults.get(customerId) === paymentMethodId) this.defaults.delete(customerId);
  }
  async createConnectedAccount(input: { userId: string }) {
    return `acct_mock_${input.userId}`;
  }
  async createOnboardingLink(accountId: string) {
    return `${env.API_PUBLIC_URL}/api/v1/dev/payouts/onboarding-complete?account=${accountId}`;
  }
  async getAccount(): Promise<ConnectedAccountInfo> {
    return {
      payoutsEnabled: true,
      detailsSubmitted: true,
      requirementsDue: [],
      externalAccount: { type: 'bank_account', bankName: 'Mock Bank', last4: '6789', currency: 'usd' },
    };
  }
  async getAccountBalance() {
    return { availableCents: 0, pendingCents: 0 };
  }
  async createTransfer() {
    return { id: `tr_mock_${randomUUID().slice(0, 8)}` };
  }
  async reverseTransfer() {}
  async updatePayoutSchedule() {}
  constructEvent(rawBody: Buffer): ProviderEvent {
    return JSON.parse(rawBody.toString('utf8')) as ProviderEvent;
  }
}

export const payments: PaymentsProvider = env.PAYMENTS_DRIVER === 'stripe' ? new StripeProvider() : new MockProvider();
