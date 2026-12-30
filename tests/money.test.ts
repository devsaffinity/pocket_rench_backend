import { describe, expect, it } from 'vitest';
import { calculatePrice } from '../src/utils/money';

describe('calculatePrice', () => {
  it('matches the checkout screen: $100, 20% off, 5% fee → $84; mechanic nets $68 after 15%', () => {
    const p = calculatePrice({ priceCents: 10000, discountCents: 2000, serviceFeePercent: 5, commissionPercent: 15 });
    expect(p.subtotalCents).toBe(8000);
    expect(p.serviceFeeCents).toBe(400);
    expect(p.totalCents).toBe(8400);
    expect(p.commissionCents).toBe(1200);
    expect(p.mechanicNetCents).toBe(6800);
  });

  it('never discounts below zero', () => {
    const p = calculatePrice({ priceCents: 5000, discountCents: 9000, serviceFeePercent: 5, commissionPercent: 15 });
    expect(p.subtotalCents).toBe(0);
    expect(p.totalCents).toBe(0);
  });
});
