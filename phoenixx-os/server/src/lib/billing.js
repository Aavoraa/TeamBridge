/** Per-employee pricing rules shared by billing, seat limits and the console. */
import { razorpayConfigured } from '../services/razorpay.js';

export const GST_RATE = 0.18;
export const TRIAL_DAYS = 7;
export const MIN_SEATS = 10;

/** Plan prices are per employee: a month, or a whole year. */
export const planPrice = (plan, cycle) => Number(cycle === 'yearly' ? plan.price_yearly_minor : plan.price_monthly_minor);

/**
 * A trial that ran out without payment. Only enforced once online payment is
 * set up, so nobody is locked out while there is no way to pay. A workspace
 * that has authorised payment gets two days for the first charge to land.
 */
export function trialExpired(sub, now = Date.now()) {
  if (!razorpayConfigured() || sub?.status !== 'trial' || !sub.trial_ends_at) return false;
  const grace = sub.gateway_ref ? 2 * 86_400_000 : 0;
  return Date.parse(sub.trial_ends_at) + grace < now;
}
