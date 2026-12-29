# Billing

Plans are charged per employee (minimum 10) plus 18% GST, and renew automatically
through Razorpay Subscriptions. New workspaces get a 7-day trial with no card.

| Plan | Monthly, per employee | Yearly, per employee |
|---|---|---|
| Starter | ₹49 | ₹492 |
| Growth | ₹79 | ₹792 |
| Business | ₹119 | ₹1,188 |

## Setting up (use test keys first)

1. In Razorpay, enable Subscriptions and create API keys.
2. Add a webhook to `https://<app domain>/api/v1/billing/webhook` with a secret of your choice,
   and select every `subscription.*` event.
3. Put `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` in a private
   env file and run `infra/aws/set-secrets.ps1 -EnvFile <file>`. Never commit them.

## Before switching it on

- Once the keys are set, any workspace whose trial has already ended becomes read-only until it
  subscribes. Billing and data export stay open. Extend or activate existing customers first.
- Plan prices are changed once, on the first start after deploying.

## Rules

- A plan is switched on only after Razorpay confirms it (`services/subscriptionSync.js`).
- UPI and bank mandates cannot be edited: cancel the renewal and subscribe again.
- Coupons are not applied to auto-renewing payments, and add-ons are not sold online.
- New seats on a UPI or bank mandate start only when the paid period ends.
- Existing manually billed customers lose their old user cap (15, 30 or 50). Review them before deploying.

## Not verified against a live Razorpay account

Test these with test keys: a card and a UPI subscription, a plan or seat change on a live card
subscription (including what Razorpay charges for it), a failed renewal, and cancellation.
