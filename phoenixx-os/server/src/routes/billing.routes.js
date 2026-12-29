import { Router } from 'express';
import { z } from 'zod';
import { get, all, run, tx } from '../db/index.js';
import { uuid, nowIso, addDays, addMonths, parseJson, daysBetween } from '../lib/util.js';
import { ok, created, validate, notFound, badRequest, audit, ApiError } from '../lib/http.js';
import { requires } from '../middleware/rbac.js';
import { idempotency } from '../middleware/common.js';
import { config } from '../config.js';
import { razorpay, requireRazorpay, razorpayConfigured, validSubscriptionSignature } from '../services/razorpay.js';
import { syncSubscription, openMandates, cancelMandate } from '../services/subscriptionSync.js';
import { GST_RATE, MIN_SEATS, planPrice } from '../lib/billing.js';

const router = Router();

/**
 * PRD 4 - subscription billing: per employee, auto-renewing through Razorpay
 * Subscriptions. A browser can ask for a subscription but can never switch a
 * plan on; that happens only in services/subscriptionSync.js.
 */

const hydratePlan = (p) => ({ ...p, features: parseJson(p.features, {}), limits: parseJson(p.limits, {}) });

// ------------------------------------------------------------------- plans
router.get('/plans', async (req, res) => ok(res, (await all(
  'SELECT * FROM plans WHERE active = 1 ORDER BY sort',
)).map(hydratePlan)));

// ------------------------------------------------------------ subscription
router.get('/subscription', requires('billing', 'view'), async (req, res) => {
  const sub = await get(
    `SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.features, p.limits, p.band_min_users,
            p.band_max_users, p.price_monthly_minor, p.price_yearly_minor, p.addon_user_monthly_minor,
            c.code AS coupon_code
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id
       LEFT JOIN coupons c ON c.id = s.coupon_id
      WHERE s.tenant_id = ? ORDER BY s.created_at DESC LIMIT 1`,
    [req.auth.tenantId],
  );
  if (!sub) throw notFound('Subscription');

  const seats = Number((await get(
    "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND deleted_at IS NULL AND role != 'client' AND status != 'disabled'",
    [req.auth.tenantId],
  ))?.n || 0);

  const usage = {
    users: seats,
    users_limit: sub.gateway === 'razorpay' ? sub.seats : sub.band_max_users,
    clients: Number((await get('SELECT COUNT(*) AS n FROM clients WHERE tenant_id = ? AND deleted_at IS NULL', [req.auth.tenantId]))?.n || 0),
    clients_limit: parseJson(sub.limits, {}).clients ?? null,
    storage_mb: Math.round(Number((await get('SELECT COALESCE(SUM(size_bytes),0) AS b FROM attachments WHERE tenant_id = ? AND deleted_at IS NULL',
      [req.auth.tenantId]))?.b || 0) / 1_048_576),
    storage_limit_mb: parseJson(sub.limits, {}).storage_mb ?? null,
    whatsapp_sent: Number((await get("SELECT COUNT(*) AS n FROM notifications WHERE tenant_id = ? AND channel = 'whatsapp' AND created_at >= ?",
      [req.auth.tenantId, sub.current_period_start || nowIso()]))?.n || 0),
    whatsapp_credits: parseJson(sub.limits, {}).wa_credits ?? null,
  };

  return ok(res, {
    ...sub,
    features: parseJson(sub.features, {}),
    limits: parseJson(sub.limits, {}),
    usage,
    min_seats: MIN_SEATS,
    scheduled: await get(
      `SELECT g.seats, g.billing_cycle, p.name AS plan_name FROM gateway_subscriptions g JOIN plans p ON p.id = g.plan_id
        WHERE g.tenant_id = ? AND g.status = 'authenticated' AND g.superseded = 0 AND g.id != ?
        ORDER BY g.created_at DESC LIMIT 1`,
      [req.auth.tenantId, sub.gateway_ref || ''],
    ) || null,
    payments_enabled: razorpayConfigured(),
    trial_days_left: sub.status === 'trial' && sub.trial_ends_at
      ? Math.max(0, daysBetween(new Date(), sub.trial_ends_at)) : null,
    invoices: await all('SELECT * FROM subscription_invoices WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 12',
      [req.auth.tenantId]),
  });
});

const latestSubscription = (tenantId) => get(
  'SELECT * FROM subscriptions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 1', [tenantId],
);

const activeSeats = async (tenantId) => Number((await get(
  "SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND deleted_at IS NULL AND role != 'client' AND status != 'disabled'",
  [tenantId],
))?.n || 0);

const changeSchema = z.object({
  plan_code: z.string(),
  billing_cycle: z.enum(['monthly', 'yearly']).optional(),
  seats: z.number().int().min(1).max(100_000).optional(),
  coupon_code: z.string().optional(),
});

/** Price of the chosen plan for the chosen number of employees, GST on top. */
async function quoteFor(tenantId, body) {
  // Refused rather than ignored, so nobody pays full price believing a discount applied.
  if (body.coupon_code) throw badRequest('Coupons cannot be used with auto-renewing payments yet.');
  const plan = await get('SELECT * FROM plans WHERE code = ? AND active = 1', [body.plan_code]);
  if (!plan) throw notFound('Plan');
  const sub = await latestSubscription(tenantId);
  const cycle = body.billing_cycle || sub?.billing_cycle || 'monthly';
  const used = await activeSeats(tenantId);
  const seats = body.seats ?? Math.max(MIN_SEATS, used, sub?.gateway === 'razorpay' ? Number(sub.seats) : 0);
  if (seats < MIN_SEATS) throw badRequest(`Plans start at ${MIN_SEATS} employees.`);
  if (seats < used) throw badRequest(`This workspace already has ${used} people. Choose at least ${used} seats.`);

  // Razorpay charges unit price x seats, so GST is rounded into the unit price.
  const unit = planPrice(plan, cycle);
  const unitWithGst = Math.round(unit * (1 + GST_RATE));
  const taxable = unit * seats;
  return {
    plan,
    sub,
    unitWithGst,
    quote: {
      plan_code: plan.code,
      cycle,
      seats,
      unit_minor: unit,
      taxable_minor: taxable,
      gst_minor: unitWithGst * seats - taxable,
      total_minor: unitWithGst * seats,
      currency: plan.currency,
    },
  };
}

/** Razorpay plans are immutable: one per (price, period), created on first use. */
async function gatewayPlan(plan, cycle, amount) {
  const key = `${config.billing.razorpayKeyId}:${plan.code}:${cycle}:${amount}`;
  const existing = await get('SELECT remote_id FROM gateway_plans WHERE key = ?', [key]);
  if (existing) return existing.remote_id;
  const remote = await razorpay('POST', '/plans', {
    period: cycle === 'yearly' ? 'yearly' : 'monthly',
    interval: 1,
    item: { name: `TeamBridge ${plan.name} - per employee, ${cycle}, incl. GST`, amount, currency: plan.currency },
  });
  await run('INSERT INTO gateway_plans (key, remote_id, created_at) VALUES (?,?,?) ON CONFLICT (key) DO NOTHING', [key, remote.id, nowIso()]);
  return remote.id;
}

router.post('/subscription/quote', requires('billing', 'view'), async (req, res) => {
  const body = validate(changeSchema, req.body);
  return ok(res, (await quoteFor(req.auth.tenantId, body)).quote);
});

/**
 * S3/S4 - subscribe, or change plan or seats. A new subscriber gets a Razorpay
 * subscription to authorise in Checkout; an existing one is updated in place.
 */
router.post('/subscription/change', requires('billing', 'edit'), idempotency, async (req, res) => {
  const body = validate(changeSchema, req.body);
  const { tenantId } = req.auth;
  const { plan, sub, quote, unitWithGst } = await quoteFor(tenantId, body);
  if (!sub) throw notFound('Subscription');
  requireRazorpay();
  if (sub.admin_hold) throw new ApiError(403, 'on_hold', 'This workspace is on hold. Please contact support.');

  const planId = await gatewayPlan(plan, quote.cycle, unitWithGst);
  const live = sub.gateway === 'razorpay' && sub.gateway_ref?.startsWith('sub_') && !sub.cancelled_at
    && ['trial', 'active', 'past_due'].includes(sub.status);

  if (live) {
    if (sub.status === 'past_due') throw badRequest('A payment is outstanding. Complete it before changing the plan.');
    const path = `/subscriptions/${encodeURIComponent(sub.gateway_ref)}`;
    try {
      await razorpay('PATCH', path, { plan_id: planId, quantity: quote.seats, schedule_change_at: 'now', customer_notify: true });
    } catch (err) {
      throw new ApiError(409, 'change_not_supported',
        `Razorpay could not change this subscription (${err.message}). UPI and bank mandates cannot be changed: cancel the renewal, then subscribe again. The new plan and seats start when the paid period ends.`);
    }
    await run('UPDATE gateway_subscriptions SET plan_id = ?, billing_cycle = ?, seats = ? WHERE id = ?',
      [plan.id, quote.cycle, quote.seats, sub.gateway_ref]);
    await syncSubscription(sub.gateway_ref);
    await audit(req, { entity: 'subscription', entityId: sub.id, action: 'update', after: { plan: plan.code, cycle: quote.cycle, seats: quote.seats } });
    return ok(res, { quote, status: 'updated' });
  }

  // Only one mandate may be waiting: withdraw earlier ones, unless one has meanwhile been paid.
  for (const m of await openMandates(tenantId, sub.gateway_ref)) {
    await syncSubscription(m.id);
    if ((await latestSubscription(tenantId)).gateway_ref === m.id) {
      throw new ApiError(409, 'already_subscribed', 'Your earlier payment has gone through. Refresh this page.');
    }
    const now = await get('SELECT status FROM gateway_subscriptions WHERE id = ?', [m.id]);
    if (!['cancelled', 'completed', 'expired'].includes(now.status)) await cancelMandate(m.id);
  }

  // First charge waits for the free trial, or for a cancelled period already paid for.
  const paidUntil = sub.status === 'trial' ? sub.trial_ends_at : sub.status === 'active' ? sub.current_period_end : null;
  const startAt = paidUntil && Date.parse(paidUntil) > Date.now() + 15 * 60_000
    ? Math.floor(Date.parse(paidUntil) / 1000) : null;

  const remote = await razorpay('POST', '/subscriptions', {
    plan_id: planId,
    quantity: quote.seats,
    total_count: quote.cycle === 'yearly' ? 10 : 120,
    customer_notify: true,
    ...(startAt ? { start_at: startAt } : {}),
    notes: { tenant_id: tenantId },
  });
  await run(
    `INSERT INTO gateway_subscriptions (id, tenant_id, subscription_id, plan_id, billing_cycle, seats, status, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    [remote.id, tenantId, sub.id, plan.id, quote.cycle, quote.seats, remote.status, nowIso()],
  );
  await audit(req, { entity: 'subscription', entityId: sub.id, action: 'update', after: { checkout: remote.id, plan: plan.code, seats: quote.seats } });

  return ok(res, {
    quote,
    status: 'awaiting_payment',
    first_charge_at: startAt ? new Date(startAt * 1000).toISOString() : null,
    checkout: { key_id: config.billing.razorpayKeyId, subscription_id: remote.id },
  });
});

/** Called when Razorpay Checkout succeeds. The signature proves it came from Razorpay. */
router.post('/subscription/verify', requires('billing', 'edit'), async (req, res) => {
  const body = validate(z.object({
    razorpay_payment_id: z.string(),
    razorpay_subscription_id: z.string(),
    razorpay_signature: z.string(),
  }), req.body);
  const record = await get('SELECT * FROM gateway_subscriptions WHERE id = ? AND tenant_id = ?',
    [body.razorpay_subscription_id, req.auth.tenantId]);
  if (!record) throw notFound('Subscription');
  if (!validSubscriptionSignature(body.razorpay_payment_id, record.id, body.razorpay_signature)) {
    throw badRequest('Payment could not be verified');
  }
  await syncSubscription(record.id);
  return ok(res, await latestSubscription(req.auth.tenantId));
});

/** S5 - cancellation keeps a 90-day export window open. */
router.post('/subscription/cancel', requires('billing', 'edit'), async (req, res) => {
  const { reason, immediate } = validate(
    z.object({ reason: z.string().optional(), immediate: z.boolean().optional() }), req.body || {},
  );
  const sub = await latestSubscription(req.auth.tenantId);
  if (!sub) throw notFound('Subscription');

  // Stop Razorpay charging first: if that fails, nothing here changes.
  for (const m of await openMandates(req.auth.tenantId, sub.gateway_ref)) await cancelMandate(m.id);
  if (sub.gateway === 'razorpay' && sub.gateway_ref?.startsWith('sub_') && sub.status !== 'cancelled' && !sub.cancelled_at) {
    await razorpay('POST', `/subscriptions/${encodeURIComponent(sub.gateway_ref)}/cancel`,
      { cancel_at_cycle_end: !immediate && sub.status === 'active' });
  }

  const cancelAt = immediate ? nowIso() : ((sub.status === 'trial' ? sub.trial_ends_at : sub.current_period_end) || nowIso());
  await run(
    `UPDATE subscriptions SET status = ?, cancel_at = ?, cancelled_at = ?, data_export_until = ?, updated_at = ?
      WHERE id = ?`,
    [immediate ? 'cancelled' : sub.status, cancelAt, nowIso(),
      addDays(cancelAt, 90).toISOString(), nowIso(), sub.id],
  );
  if (immediate) await run("UPDATE tenants SET status = 'cancelled', updated_at = ? WHERE id = ?", [nowIso(), req.auth.tenantId]);

  await audit(req, { entity: 'subscription', entityId: sub.id, action: 'update', after: { cancelled: true, reason } });
  return ok(res, {
    ...await get('SELECT * FROM subscriptions WHERE id = ?', [sub.id]),
    message: immediate
      ? 'Subscription cancelled. Your data stays exportable for 90 days.'
      : `Subscription will end on ${cancelAt.slice(0, 10)}. Your data stays exportable for 90 days after that.`,
  });
});

/** Withdraws a scheduled cancellation where no payment mandate is involved. It never grants access. */
router.post('/subscription/reactivate', requires('billing', 'edit'), async (req, res) => {
  const sub = await latestSubscription(req.auth.tenantId);
  if (!sub) throw notFound('Subscription');
  if (!sub.cancelled_at) throw badRequest('This subscription is not cancelled');
  if (sub.gateway === 'razorpay' || sub.status === 'cancelled') {
    throw badRequest('A cancelled subscription cannot be restarted. Choose a plan to subscribe again.');
  }
  await run(
    'UPDATE subscriptions SET cancel_at = NULL, cancelled_at = NULL, data_export_until = NULL, updated_at = ? WHERE id = ?',
    [nowIso(), sub.id],
  );
  return ok(res, await get('SELECT * FROM subscriptions WHERE id = ?', [sub.id]));
});

export { router as billingRouter };
