/** Thin Razorpay REST client and signature checks. Card and UPI details never reach this server. */
import crypto from 'node:crypto';
import { config } from '../config.js';
import { ApiError } from '../lib/http.js';

// The webhook secret is required too: without webhooks, renewals and failures are never heard.
export const razorpayConfigured = () => !!(config.billing.razorpayKeyId && config.billing.razorpayKeySecret
  && config.billing.razorpayWebhookSecret);

export function requireRazorpay() {
  if (!razorpayConfigured()) {
    throw new ApiError(503, 'gateway_unconfigured', 'Online payment is not set up yet. Please contact support.');
  }
}

export async function razorpay(method, path, body) {
  requireRazorpay();
  const auth = Buffer.from(`${config.billing.razorpayKeyId}:${config.billing.razorpayKeySecret}`).toString('base64');
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(502, 'gateway_error', json?.error?.description || 'Razorpay rejected the request');
  return json;
}

function matches(message, secret, signature) {
  if (!secret || !signature) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(message).digest('hex'));
  const given = Buffer.from(String(signature));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export const validSubscriptionSignature = (paymentId, subscriptionId, signature) =>
  matches(`${paymentId}|${subscriptionId}`, config.billing.razorpayKeySecret, signature);

export const validWebhookSignature = (rawBody, signature) =>
  matches(rawBody, config.billing.razorpayWebhookSecret, signature);
