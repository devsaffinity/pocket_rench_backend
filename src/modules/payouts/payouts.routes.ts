import { z } from 'zod';
import { createRouter } from '../../core/router';
import { pageQuery, queryBool } from '../../utils/validation';
import * as payouts from './payouts.service';

const r = createRouter('/earnings', 'Mechanic: Earnings & payouts');
const mechanicOnly = ['mechanic'] as ['mechanic'];

r.get('/', {
  summary: 'Earnings screen: available, pending, this month, weekly chart, recent activity',
  auth: mechanicOnly,
  handler: ({ user }) => payouts.earningsSummary(user.id),
});

r.get('/activity', {
  summary: 'All earnings activity ("See all")',
  auth: mechanicOnly,
  query: pageQuery,
  handler: ({ user, query }) => payouts.earningsActivity(user.id, query.page, query.limit),
});

r.get('/export.csv', {
  summary: 'Download earnings as CSV',
  auth: mechanicOnly,
  raw: true,
  handler: async ({ user, res }) => {
    const csv = await payouts.earningsCsv(user.id);
    res
      .status(200)
      .set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="earnings.csv"' })
      .send(csv);
  },
});

const p = createRouter('/payouts', 'Mechanic: Earnings & payouts');

p.get('/', {
  summary: 'Payout History (tabs: all / paid / issues) + year total + upcoming payout',
  auth: mechanicOnly,
  query: pageQuery.extend({ tab: z.enum(['all', 'paid', 'issues']).default('all') }),
  handler: ({ user, query }) => payouts.listPayouts(user.id, query.tab, query.page, query.limit),
});

p.get('/account', {
  summary: 'Payout account status (pass refresh=true after returning from onboarding)',
  auth: mechanicOnly,
  query: z.object({ refresh: queryBool.optional() }),
  handler: ({ user, query }) => payouts.getPayoutAccount(user.id, query.refresh),
});

p.post('/account/onboarding', {
  summary: '"Set Up Payouts" / "Change Payout Account": returns a Stripe onboarding URL to open in the app',
  description:
    'Stripe collects the bank account or debit card and identity details on its hosted page, ' +
    'so account numbers never pass through our servers. Open the URL in an in-app browser; Stripe redirects ' +
    'to STRIPE_CONNECT_RETURN_URL when finished, then call GET /payouts/account?refresh=true.',
  auth: mechanicOnly,
  body: z.object({ businessType: z.enum(['individual', 'company']).default('individual') }),
  handler: ({ user, body }) => payouts.startPayoutOnboarding(user.id, body.businessType),
});

p.patch('/account/schedule', {
  summary: 'Payout schedule',
  auth: mechanicOnly,
  body: z.object({
    interval: z.enum(['daily', 'weekly', 'monthly']),
    weeklyAnchor: z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']).optional(),
    monthlyAnchor: z.number().int().min(1).max(28).optional(),
  }),
  handler: ({ user, body }) => payouts.updatePayoutSchedule(user.id, body),
});

export const earningsRouter = r;
export const payoutsRouter = p;
