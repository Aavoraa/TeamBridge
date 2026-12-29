import { forEachSeq } from '../src/lib/util.js';
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { useTempDatabase, startServer, signUpTenant } from './helpers.js';

// Set before the config is imported. No request leaves the machine: see the fake below.
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'test-key-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test-webhook-secret';
useTempDatabase();

/** A stand-in for Razorpay that remembers what it was asked. */
const remote = { subs: new Map(), calls: [], n: 0, refuseUpdates: false };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith('https://api.razorpay.com/')) return realFetch(url, opts);
  const path = String(url).replace('https://api.razorpay.com/v1', '');
  const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  remote.calls.push({ method, path, body });
  const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });
  const id = path.split('/')[2];
  if (method === 'POST' && path === '/plans') return reply({ id: `plan_${++remote.n}` });
  if (method === 'POST' && path === '/subscriptions') {
    const sub = { id: `sub_${++remote.n}`, status: 'created', ...body };
    remote.subs.set(sub.id, sub);
    return reply(sub);
  }
  if (method === 'PATCH') {
    if (remote.refuseUpdates) return reply({ error: { description: 'payment mode is UPI' } }, 400);
    return reply(Object.assign(remote.subs.get(id), body));
  }
  if (path.endsWith('/cancel')) {
    if (!body.cancel_at_cycle_end) remote.subs.get(id).status = 'cancelled';
    return reply(remote.subs.get(id));
  }
  return reply(remote.subs.get(id));
};

const hmac = (secret, message) => crypto.createHmac('sha256', secret).update(message).digest('hex');
const unix = (date) => Math.floor(date.getTime() / 1000);

const db = await import('../src/db/index.js');
const { uuid, nowIso, addDays, addMonths } = await import('../src/lib/util.js');

await db.migrate();

/** Per-employee prices, as seeded in db/plans.js. */
const PLANS = [
  { code: 'starter', name: 'Starter', monthly: 4_900, yearly: 49_200 },
  { code: 'growth', name: 'Growth', monthly: 7_900, yearly: 79_200 },
  { code: 'business', name: 'Business', monthly: 11_900, yearly: 118_800 },
];

await forEachSeq(PLANS, async (p, i) => {
  await db.run(
    `INSERT INTO plans (id, code, name, band_min_users, band_max_users, price_monthly_minor,
       price_yearly_minor, addon_user_monthly_minor, features, limits, sort, created_at)
     VALUES (?,?,?,1,100000,?,?,0,?,?,?,?)`,
    [uuid(), p.code, p.name, p.monthly, p.yearly,
      JSON.stringify({ custom_roles: p.code !== 'starter', api_access: p.code === 'business' }),
      JSON.stringify({ clients: p.code === 'business' ? null : 200, storage_mb: 20_000, wa_credits: 5_000 }),
      i, nowIso()],
  );
});

const api = await startServer();
after(() => api.close());

const session = await signUpTenant(api, { agency_name: 'Billing Co', email: 'billing@test.test', plan_code: 'growth' });
const token = session.access_token;
const tenantId = session.tenant.id;

const subscription = async () => await db.get('SELECT * FROM subscriptions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 1', [tenantId]);
const change = (body) => api.post('/billing/subscription/change', body, { token });
const verify = (subscriptionId, signature) => api.post('/billing/subscription/verify', {
  razorpay_payment_id: 'pay_auth', razorpay_subscription_id: subscriptionId,
  razorpay_signature: signature ?? hmac('test-key-secret', `pay_auth|${subscriptionId}`),
}, { token });

let eventNo = 0;
async function webhook(event, id, { payment, signature, eventId } = {}) {
  const body = { event, payload: { subscription: { entity: { id } }, ...(payment ? { payment: { entity: payment } } : {}) } };
  return api.post('/billing/webhook', body, {
    headers: {
      'x-razorpay-signature': signature ?? hmac('test-webhook-secret', JSON.stringify(body)),
      'x-razorpay-event-id': eventId ?? `evt_${++eventNo}`,
    },
  });
}
const goActive = (id, days = 30) => Object.assign(remote.subs.get(id), {
  status: 'active', current_start: unix(new Date()), current_end: unix(addDays(new Date(), days)),
});

let firstSub;

describe('quoting a plan', () => {
  test('the price is per employee with GST on top', async () => {
    const q = (await api.post('/billing/subscription/quote', { plan_code: 'growth', seats: 25 }, { token })).body.data;
    assert.equal(q.taxable_minor, 7_900 * 25);
    assert.equal(q.gst_minor, Math.round(q.taxable_minor * 0.18));
    assert.equal(q.total_minor, q.taxable_minor + q.gst_minor);
  });

  test('yearly is charged for the whole year', async () => {
    const q = (await api.post('/billing/subscription/quote', { plan_code: 'starter', billing_cycle: 'yearly', seats: 10 }, { token })).body.data;
    assert.equal(q.taxable_minor, 41 * 12 * 10 * 100);
  });

  test('fewer than ten employees, an unknown plan and coupons are refused', async () => {
    assert.equal((await change({ plan_code: 'growth', seats: 9 })).status, 400);
    assert.equal((await change({ plan_code: 'nope' })).status, 404);
    assert.equal((await change({ plan_code: 'growth', coupon_code: 'X' })).status, 400);
  });

  test('a new workspace gets a seven-day trial', async () => {
    const days = (Date.parse((await subscription()).trial_ends_at) - Date.now()) / 86_400_000;
    assert.ok(days > 6.9 && days <= 7, `${days}`);
  });
});

describe('subscribing', () => {
  test('asking to subscribe activates nothing', async () => {
    const res = await change({ plan_code: 'growth', billing_cycle: 'monthly', seats: 25 });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'awaiting_payment');
    firstSub = res.body.data.checkout.subscription_id;
    const sent = remote.subs.get(firstSub);
    assert.equal(sent.quantity, 25);
    assert.equal(sent.start_at, unix(new Date((await subscription()).trial_ends_at)), 'first charge waits for the trial to end');
    assert.equal(remote.calls.find((c) => c.path === '/plans').body.item.amount, 9_322);
    assert.equal((await subscription()).gateway_ref, null);
  });

  test('a forged checkout signature is refused', async () => {
    remote.subs.get(firstSub).status = 'authenticated';
    assert.equal((await verify(firstSub, 'forged')).status, 400);
    assert.equal((await subscription()).gateway_ref, null);
  });

  test('a genuine signature records the mandate; the plan stays on trial until charged', async () => {
    assert.equal((await verify(firstSub)).status, 200);
    const sub = await subscription();
    assert.equal(sub.status, 'trial');
    assert.equal(sub.gateway_ref, firstSub);
    assert.equal(Number(sub.seats), 25);
  });

  test('an unsigned webhook is refused', async () => {
    goActive(firstSub);
    assert.equal((await webhook('subscription.charged', firstSub, { signature: 'nope' })).status, 401);
    assert.equal((await subscription()).status, 'trial');
  });

  test('a signed charge activates the plan and raises one GST invoice', async () => {
    const payment = { id: 'pay_1', amount: 9_322 * 25, currency: 'INR' };
    assert.equal((await webhook('subscription.charged', firstSub, { payment, eventId: 'evt_same' })).status, 200);
    assert.equal((await webhook('subscription.charged', firstSub, { payment, eventId: 'evt_same' })).body.data.duplicate, true);
    await webhook('subscription.activated', firstSub, { payment });
    assert.equal((await subscription()).status, 'active');
    const invoices = await db.all("SELECT * FROM subscription_invoices WHERE tenant_id = ? AND status = 'paid'", [tenantId]);
    assert.equal(invoices.length, 1);
    assert.equal(Number(invoices[0].amount_minor) + Number(invoices[0].tax_minor), 9_322 * 25);
  });

  test('paid seats are a hard limit, even with allow_addon', async () => {
    for (let i = 0; i < 24; i++) {
      await db.run(
        `INSERT INTO users (id, tenant_id, email, password_hash, name, role, status, created_at, updated_at)
         VALUES (?,?,?, 'x', ?, 'employee', 'active', ?, ?)`,
        [uuid(), tenantId, `seat${i}@billing.test`, `Seat ${i}`, nowIso(), nowIso()],
      );
    }
    const res = await api.post('/users?allow_addon=true', { name: 'One Too Many', email: 'extra@billing.test', role: 'employee' }, { token });
    assert.equal(res.status, 400);
  });

  test('turning a client login into a staff login needs a free seat', async () => {
    const id = uuid();
    await db.run(
      `INSERT INTO users (id, tenant_id, email, password_hash, name, role, status, created_at, updated_at)
       VALUES (?,?,'portal@billing.test','x','Portal','client','active',?,?)`, [id, tenantId, nowIso(), nowIso()],
    );
    const res = await api.patch(`/users/${id}`, { role: 'employee' }, { token });
    assert.equal(res.status, 400);
    assert.match(res.body.error.message, /paid seats/);
  });

  test('fewer seats than people is refused', async () => {
    const res = await change({ plan_code: 'growth', seats: 10 });
    assert.equal(res.status, 400);
    assert.match(res.body.error.message, /already has 25/);
  });

  test('adding seats updates the same subscription', async () => {
    assert.equal((await change({ plan_code: 'business', seats: 30 })).body.data.status, 'updated');
    const sub = await subscription();
    assert.equal(sub.gateway_ref, firstSub);
    assert.equal(Number(sub.seats), 30);
  });

  test('when Razorpay cannot update a mandate, nothing changes', async () => {
    remote.refuseUpdates = true;
    const res = await change({ plan_code: 'growth', seats: 40 });
    remote.refuseUpdates = false;
    assert.equal(res.status, 409);
    assert.equal(Number((await subscription()).seats), 30);
  });

  test('failed renewals warn first, then make the workspace read-only', async () => {
    remote.subs.get(firstSub).status = 'pending';
    await webhook('subscription.pending', firstSub);
    assert.equal((await subscription()).status, 'past_due');
    assert.equal((await api.post('/crm/clients', { name: 'Still allowed' }, { token })).status, 201);

    remote.subs.get(firstSub).status = 'halted';
    await webhook('subscription.halted', firstSub);
    const write = await api.post('/crm/clients', { name: 'Should not save' }, { token });
    assert.equal(write.status, 402);
    assert.equal((await api.get('/crm/clients', { token })).status, 200);

    goActive(firstSub);
    await webhook('subscription.activated', firstSub);
    assert.equal((await api.post('/crm/clients', { name: 'Back' }, { token })).status, 201);
  });
});

describe('cancelling', () => {
  test('stops the renewal at Razorpay and keeps the paid period', async () => {
    const res = await api.post('/billing/subscription/cancel', { immediate: false }, { token });
    assert.equal(res.status, 200);
    assert.deepEqual(remote.calls.at(-1).body, { cancel_at_cycle_end: true });
    assert.equal((await subscription()).status, 'active');
  });

  test('cannot be undone for free', async () => {
    assert.equal((await api.post('/billing/subscription/reactivate', {}, { token })).status, 400);
  });

  test('subscribing again starts charging when the paid period ends', async () => {
    const res = await change({ plan_code: 'starter', seats: 30 });
    assert.ok(res.body.data.first_charge_at);
    const next = res.body.data.checkout.subscription_id;
    remote.subs.get(next).status = 'authenticated';
    await verify(next);
    assert.equal((await subscription()).gateway_ref, firstSub, 'the paid plan runs to its end first');

    goActive(next);
    await webhook('subscription.activated', next);
    const sub = await subscription();
    assert.equal(sub.gateway_ref, next);
    assert.equal(sub.cancelled_at, null);

    // A late event about the old subscription must not undo the new one.
    remote.subs.get(firstSub).status = 'cancelled';
    await webhook('subscription.cancelled', firstSub);
    assert.equal((await subscription()).status, 'active');
  });

  test('cancelling immediately makes a lapsed workspace read-only, but it can still pay', async () => {
    await api.post('/billing/subscription/cancel', { immediate: true }, { token });
    assert.equal((await api.post('/crm/clients', { name: 'No' }, { token })).status, 402);
    assert.equal((await api.post('/billing/subscription/reactivate', {}, { token })).status, 400);
    assert.equal((await change({ plan_code: 'growth', seats: 30 })).status, 200);
  });
});

describe('an unpaid trial', () => {
  test('becomes read-only when it ends, with billing still open', async () => {
    await db.run(
      "UPDATE subscriptions SET status = 'trial', gateway = NULL, gateway_ref = NULL, cancelled_at = NULL, trial_ends_at = ? WHERE tenant_id = ?",
      [addDays(new Date(), -1).toISOString(), tenantId],
    );
    const res = await api.post('/crm/clients', { name: 'No' }, { token });
    assert.equal(res.status, 402);
    assert.match(res.body.error.message, /trial has ended/);
    assert.equal((await change({ plan_code: 'growth', seats: 30 })).body.data.first_charge_at, null);
    await db.run("UPDATE subscriptions SET status = 'active' WHERE tenant_id = ?", [tenantId]);
  });
});

describe('one mandate at a time', () => {
  const reset = () => db.run(
    "UPDATE subscriptions SET status = 'active', gateway = NULL, gateway_ref = NULL, cancelled_at = NULL, admin_hold = 0 WHERE tenant_id = ?", [tenantId]);

  test('a second checkout withdraws the first', async () => {
    await reset();
    const one = (await change({ plan_code: 'growth', seats: 30 })).body.data.checkout.subscription_id;
    await change({ plan_code: 'growth', seats: 30 });
    assert.equal(remote.subs.get(one).status, 'cancelled');
    goActive(one);
    remote.subs.get(one).status = 'cancelled';
    await webhook('subscription.cancelled', one);
    assert.equal((await subscription()).gateway_ref, null);
  });

  test('no payment lifts a platform hold', async () => {
    await reset();
    const id = (await change({ plan_code: 'growth', seats: 30 })).body.data.checkout.subscription_id;
    await db.run("UPDATE subscriptions SET status = 'suspended', admin_hold = 1 WHERE tenant_id = ?", [tenantId]);
    goActive(id);
    await webhook('subscription.activated', id);
    assert.equal((await subscription()).status, 'suspended');
    assert.equal(remote.subs.get(id).status, 'cancelled');
    assert.equal((await change({ plan_code: 'growth', seats: 30 })).status, 403);
  });
});
