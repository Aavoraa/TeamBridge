/**
 * The only place a paid plan is switched on or off. Callers pass a Razorpay
 * subscription fetched from Razorpay itself, never data sent by a browser, so
 * webhooks arriving late or out of order cannot move a workspace backwards.
 */
import { get, all, run, tx } from '../db/index.js';
import { nowIso, addDays, uuid } from '../lib/util.js';
import { razorpay, razorpayConfigured } from './razorpay.js';
import { GST_RATE } from '../lib/billing.js';

const iso = (seconds) => (seconds ? new Date(seconds * 1000).toISOString() : null);

const setTenant = (tenantId, status) =>
  run('UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?', [status, nowIso(), tenantId]);

const DEAD = ['cancelled', 'completed', 'expired'];

// One sync at a time per workspace, so an older answer from Razorpay cannot
// overwrite a newer one. The app runs as a single process.
const queues = new Map();
function inTurn(key, fn) {
  const next = (queues.get(key) || Promise.resolve()).then(fn, fn);
  queues.set(key, next.catch(() => {}));
  return next;
}

export async function syncSubscription(remoteId) {
  const record = await get('SELECT tenant_id FROM gateway_subscriptions WHERE id = ?', [remoteId]);
  return record ? inTurn(record.tenant_id, () => sync(remoteId)) : null;
}

const cancelRemote = (id) => razorpay('POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: false });

/** Every mandate of a workspace that could still charge it, apart from `keep`. */
export const openMandates = (tenantId, keep = null) => all(
  `SELECT * FROM gateway_subscriptions WHERE tenant_id = ? AND id != ? AND status NOT IN ('cancelled', 'completed', 'expired')`,
  [tenantId, keep || ''],
);

export async function cancelMandate(id) {
  await cancelRemote(id);
  await run("UPDATE gateway_subscriptions SET superseded = 1, status = 'cancelled' WHERE id = ?", [id]);
}

async function sync(remoteId) {
  const record = await get('SELECT * FROM gateway_subscriptions WHERE id = ?', [remoteId]);
  if (!record) return null;
  const remote = await razorpay('GET', `/subscriptions/${encodeURIComponent(remoteId)}`);
  const sub = await get('SELECT * FROM subscriptions WHERE id = ?', [record.subscription_id]);
  if (!sub) return null;

  // Replaced or held by the platform: it must not switch anything on, and must stop charging.
  if (record.superseded || sub.admin_hold) {
    await run('UPDATE gateway_subscriptions SET status = ? WHERE id = ?', [remote.status, remoteId]);
    if (!DEAD.includes(remote.status)) await cancelMandate(remoteId);
    return remote;
  }

  const current = sub.gateway_ref === remoteId;
  const future = remote.start_at && remote.start_at * 1000 > Date.now();
  // A cancelled-but-still-paid period finishes before its replacement takes over.
  const stillPaid = !current && sub.status === 'active' && sub.current_period_end > nowIso();
  let replaced = null;

  await tx(async () => {
    await run('UPDATE gateway_subscriptions SET status = ? WHERE id = ?', [remote.status, remoteId]);

    const takeOver = remote.status === 'active' || (remote.status === 'authenticated' && future && !stillPaid);
    if (takeOver) {
      if (!current && sub.gateway === 'razorpay' && sub.gateway_ref) replaced = sub.gateway_ref;
      const trial = remote.status === 'authenticated';
      await run(
        `UPDATE subscriptions SET plan_id = ?, billing_cycle = ?, seats = ?, status = ?, gateway = 'razorpay',
           gateway_ref = ?, trial_ends_at = ?, current_period_start = ?, current_period_end = ?,
           cancel_at = ?, cancelled_at = ?, data_export_until = NULL, updated_at = ? WHERE id = ?`,
        [record.plan_id, record.billing_cycle, record.seats, trial ? 'trial' : 'active', remoteId,
          trial ? iso(remote.start_at) : null,
          iso(remote.current_start) || nowIso(), iso(remote.current_end) || iso(remote.start_at),
          // Keep a cancellation already scheduled on this same subscription.
          current ? sub.cancel_at : null, current ? sub.cancelled_at : null, nowIso(), sub.id],
      );
      await setTenant(record.tenant_id, 'active');
      if (replaced) await run('UPDATE gateway_subscriptions SET superseded = 1 WHERE id = ?', [replaced]);
      return;
    }
    if (!current) return;

    if (remote.status === 'pending') {
      await run("UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE id = ?", [nowIso(), sub.id]);
    } else if (remote.status === 'halted' || remote.status === 'paused') {
      await run("UPDATE subscriptions SET status = 'suspended', updated_at = ? WHERE id = ?", [nowIso(), sub.id]);
      await setTenant(record.tenant_id, 'suspended');
    } else if (DEAD.includes(remote.status)) {
      // A replacement is already authorised: stay usable until its first charge is taken.
      const next = await get(
        `SELECT * FROM gateway_subscriptions WHERE tenant_id = ? AND id != ? AND superseded = 0
           AND status IN ('authenticated', 'pending') ORDER BY created_at DESC LIMIT 1`,
        [record.tenant_id, remoteId],
      );
      if (next) {
        await run(
          `UPDATE subscriptions SET plan_id = ?, billing_cycle = ?, seats = ?, status = 'past_due', gateway_ref = ?,
             cancel_at = NULL, cancelled_at = NULL, data_export_until = NULL, updated_at = ? WHERE id = ?`,
          [next.plan_id, next.billing_cycle, next.seats, next.id, nowIso(), sub.id],
        );
      } else if (sub.status === 'trial' && sub.trial_ends_at > nowIso()) {
        // Cancelled before the first charge: the free trial still runs out its days.
        await run(
          'UPDATE subscriptions SET gateway = NULL, gateway_ref = NULL, updated_at = ? WHERE id = ?',
          [nowIso(), sub.id],
        );
      } else {
        await run(
          `UPDATE subscriptions SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, ?),
             data_export_until = ?, updated_at = ? WHERE id = ?`,
          [nowIso(), addDays(new Date(), 90).toISOString(), nowIso(), sub.id],
        );
        await setTenant(record.tenant_id, 'cancelled');
      }
    }
  });

  // Never leave two mandates charging the same workspace. A failure is retried by reconcileBilling.
  if (replaced) {
    await cancelRemote(replaced)
      .then(() => run("UPDATE gateway_subscriptions SET status = 'cancelled' WHERE id = ?", [replaced]))
      .catch((err) => console.error(JSON.stringify({ t: nowIso(), msg: 'could not cancel replaced subscription', id: replaced, error: err.message })));
  }
  return remote;
}

/** One invoice per captured renewal payment; safe to call twice. */
export async function recordCharge(remoteId, payment) {
  const record = await get('SELECT * FROM gateway_subscriptions WHERE id = ?', [remoteId]);
  if (!record || !payment?.id) return;
  const total = Number(payment.amount);
  const taxable = Math.round(total / (1 + GST_RATE));
  await run(
    `INSERT INTO subscription_invoices (id, tenant_id, subscription_id, number, amount_minor, tax_minor,
       total_minor, currency, status, gateway_payment_id, paid_at, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'paid', ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [uuid(), record.tenant_id, record.subscription_id, `PHX-SUB-${payment.id.replace(/^pay_/, '')}`,
      taxable, total - taxable, total, payment.currency || 'INR', payment.id, nowIso(), nowIso()],
  );
}

/**
 * Backstop for missed webhooks and failed cancellations: asks Razorpay again
 * about replaced mandates still open and paid periods that have run out.
 */
export async function reconcileBilling() {
  if (!razorpayConfigured()) return 0;
  const stale = await all(
    `SELECT g.id FROM gateway_subscriptions g JOIN subscriptions s ON s.id = g.subscription_id
      WHERE g.status NOT IN ('cancelled', 'completed', 'expired')
        AND (g.superseded = 1
          OR g.status IN ('authenticated', 'pending', 'halted')
          OR (g.id = s.gateway_ref AND s.current_period_end < ?))`,
    [nowIso()],
  );
  for (const { id } of stale) {
    await syncSubscription(id).catch((err) => console.error(JSON.stringify({ t: nowIso(), msg: 'billing reconcile failed', id, error: err.message })));
  }
  return stale.length;
}
