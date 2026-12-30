/** All amounts in the system are integer cents (USD). */

export function percentOf(amountCents: number, percent: number): number {
  return Math.round((amountCents * percent) / 100);
}

export function formatUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export interface PriceBreakdown {
  priceCents: number;
  discountCents: number;
  subtotalCents: number;
  serviceFeePercent: number;
  serviceFeeCents: number;
  totalCents: number;
  commissionPercent: number;
  commissionCents: number;
  mechanicNetCents: number;
  currency: 'usd';
}

/**
 * Customer pays: (price - discount) + service fee% of that.
 * Mechanic earns: (price - discount) - commission% of that.
 * e.g. $100, 20% off, 5% fee, 15% commission → customer $84.00, mechanic $68.00
 */
export function calculatePrice(input: {
  priceCents: number;
  discountCents: number;
  serviceFeePercent: number;
  commissionPercent: number;
}): PriceBreakdown {
  const discountCents = Math.min(Math.max(input.discountCents, 0), input.priceCents);
  const subtotalCents = input.priceCents - discountCents;
  const serviceFeeCents = percentOf(subtotalCents, input.serviceFeePercent);
  const commissionCents = percentOf(subtotalCents, input.commissionPercent);
  return {
    priceCents: input.priceCents,
    discountCents,
    subtotalCents,
    serviceFeePercent: input.serviceFeePercent,
    serviceFeeCents,
    totalCents: subtotalCents + serviceFeeCents,
    commissionPercent: input.commissionPercent,
    commissionCents,
    mechanicNetCents: subtotalCents - commissionCents,
    currency: 'usd',
  };
}
