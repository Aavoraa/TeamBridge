import { get, run } from '../db/index.js';
import { nowIso } from '../lib/util.js';
import { ok } from '../lib/http.js';
import { validWebhookSignature } from '../services/razorpay.js';
import { syncSubscription, recordCharge } from '../services/subscriptionSync.js';

/**
 * Razorpay webhooks: renewals, failed charges, cancellations. Public, but every
 * request must carry Razorpay's signature over the exact bytes received.
 */
export async function razorpayWebhook(req, res) {
  if (!req.rawBody || !validWebhookSignature(req.rawBody, req.get('x-razorpay-signature'))) {
    return res.status(401).json({ error: { code: 'bad_signature', message: 'Webhook signature did not verify' } });
  }
  const eventId = req.get('x-razorpay-event-id') || null;
  if (eventId && await get('SELECT id FROM gateway_events WHERE id = ?', [eventId])) return ok(res, { duplicate: true });

  const { event, payload } = req.body || {};
  const remoteId = payload?.subscription?.entity?.id;
  if (String(event).startsWith('subscription.') && remoteId) {
    await syncSubscription(remoteId);
    if (event === 'subscription.charged') await recordCharge(remoteId, payload.payment?.entity);
  }
  // Recorded only after the work succeeded, so a failure is retried by Razorpay.
  if (eventId) await run('INSERT INTO gateway_events (id, event, received_at) VALUES (?,?,?) ON CONFLICT (id) DO NOTHING', [eventId, String(event), nowIso()]);
  return ok(res, { received: true });
}
