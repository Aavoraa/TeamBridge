import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CreditCard, Check, Zap, Users2, HardDrive, MessageSquare, AlertTriangle,
} from 'lucide-react';
import { api } from '../lib/api';
import { openCheckout } from '../lib/razorpay';
import { useAuth } from '../lib/auth';
import { money, date, relative, percent, titleCase } from '../lib/format';
import {
  Badge, Button, Card, CardHeader, ConfirmDialog, EmptyState, ErrorState, Field, Input, Meter,
  Modal, PageHeader, Select, Stat, StatusBadge, Table, TableSkeleton, TD, TH, THead, TR,
  Textarea, useToast, cx, Skeleton,
} from '../components/ui';

const FEATURE_LABELS: Record<string, string> = {
  custom_roles: 'Custom roles', client_portal: 'Client portal', report_builder: 'Report builder',
  api_access: 'API access', white_label_reports: 'White-label reports', whatsapp: 'WhatsApp alerts',
};

/** PRD §4 — plan, usage against limits, plan changes with proration, and add-ons. */
export default function Billing() {
  const qc = useQueryClient();
  const toast = useToast();
  const { can, refresh } = useAuth();
  const [changing, setChanging] = useState<any>(null);
  const [query, setQuery] = useSearchParams();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>(query.get('billing') === 'yearly' ? 'yearly' : 'monthly');

  const sub = useQuery({
    queryKey: ['subscription'],
    queryFn: () => api.get('/billing/subscription').then((r) => r.data),
  });
  const plans = useQuery({
    queryKey: ['plans'],
    queryFn: () => api.get('/billing/plans').then((r) => r.data),
  });

  const cancel = useMutation({
    mutationFn: () => api.post('/billing/subscription/cancel', { immediate: false }),
    onSuccess: (res: any) => {
      toast.success(res.data.message);
      qc.invalidateQueries({ queryKey: ['subscription'] });
      setCancelOpen(false);
    },
    onError: (e: any) => toast.error(e.message),
  });

  const reactivate = useMutation({
    mutationFn: () => api.post('/billing/subscription/reactivate'),
    onSuccess: async () => {
      toast.success('Subscription reactivated.');
      qc.invalidateQueries({ queryKey: ['subscription'] });
      await refresh();
    },
  });

  if (sub.error) return <ErrorState error={sub.error} retry={sub.refetch} />;
  if (sub.isLoading || !sub.data) return <BillingSkeleton />;

  const s = sub.data;
  const usage = s.usage;
  const trialDays = s.trial_days_left;
  const canEdit = can('billing', 'edit');
  const seatsNow = Math.max(s.min_seats, usage.users, s.gateway === 'razorpay' ? Number(s.seats) : 0);
  // Arriving from the website's "Subscribe" button: open that plan's payment summary.
  const asked = query.get('intent') === 'subscribe' && canEdit
    ? plans.data?.find((p: any) => p.code === query.get('plan')) : null;
  const active = changing || (asked && {
    plan: asked, cycle, seats: Math.max(seatsNow, Math.min(100000, Math.floor(Number(query.get('employees')) || 0))),
  });
  const closeChange = () => { setChanging(null); if (asked) setQuery({}, { replace: true }); };

  return (
    <>
      <PageHeader
        title="Billing & plan"
        subtitle={`${s.plan_name} · billed ${s.billing_cycle}`}
        actions={
          <>
            {s.cancelled_at && s.status !== 'cancelled' && s.gateway !== 'razorpay' ? (
              <Button variant="primary" loading={reactivate.isPending} onClick={() => reactivate.mutate()}>
                Reactivate
              </Button>
            ) : canEdit && (
              <>
                {(!s.cancelled_at || s.scheduled) && <Button variant="ghost" onClick={() => setCancelOpen(true)}>Cancel plan</Button>}
              </>
            )}
          </>
        }
      />

      {s.status === 'trial' && (
        <Card className="mb-5 border-l-4 border-l-[var(--accent-bg)]">
          <div className="flex flex-wrap items-center gap-3 px-4 py-3">
            <Zap size={16} className="text-[var(--accent)] shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-medium text-ink">
                Trial ends {relative(s.trial_ends_at)}{trialDays != null && ` · ${trialDays} day${trialDays === 1 ? '' : 's'} left`}
              </p>
              <p className="text-[12.5px] text-subtle">
                {s.gateway_ref
                  ? 'Payment is set up. The first charge is taken when the trial ends.'
                  : 'No payment set up. Pick a plan below to keep everything running when the trial ends.'}
              </p>
            </div>
          </div>
        </Card>
      )}

      {s.status === 'past_due' && (
        <Card className="mb-5 border-l-4 border-l-[var(--negative)]">
          <div className="flex items-start gap-2.5 px-4 py-3">
            <AlertTriangle size={16} className="mt-0.5 text-[var(--negative)] shrink-0" />
            <div>
              <p className="text-[13.5px] font-medium text-[var(--negative)]">Payment outstanding</p>
              <p className="text-[12.5px] text-muted mt-0.5">
                The workspace keeps working during the grace period. If it lapses, the workspace becomes
                read-only until billing is restored — nothing is deleted.
              </p>
            </div>
          </div>
        </Card>
      )}

      {s.scheduled && (
        <Card className="mb-5 border-l-4 border-l-[var(--brand)]">
          <p className="px-4 py-3 text-[13.5px] text-ink">
            {s.scheduled.plan_name} for {s.scheduled.seats} employees, billed {s.scheduled.billing_cycle}, is
            authorised and starts when the current paid period ends.
          </p>
        </Card>
      )}

      {/* ------------------------------------------------------------ usage */}
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4 mb-5">
        <UsageStat label="Users" icon={<Users2 size={15} />}
          used={usage.users} limit={usage.users_limit} unit="" />
        <UsageStat label="Clients" icon={<CreditCard size={15} />}
          used={usage.clients} limit={usage.clients_limit} unit="" />
        <UsageStat label="Storage" icon={<HardDrive size={15} />}
          used={usage.storage_mb} limit={usage.storage_limit_mb} unit=" MB" />
        <UsageStat label="WhatsApp credits" icon={<MessageSquare size={15} />}
          used={usage.whatsapp_sent} limit={usage.whatsapp_credits} unit="" />
      </div>

      {/* ------------------------------------------------------------ plans */}
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="text-[16px] font-semibold text-ink">Plans</h2>
        <div className="flex rounded-md border border-line-strong overflow-hidden">
          {(['monthly', 'yearly'] as const).map((c) => (
            <button key={c} onClick={() => setCycle(c)} aria-pressed={cycle === c}
              className={cx('px-3 h-8 text-[13px] font-medium cursor-pointer transition-colors duration-150',
                cycle === c ? 'bg-brand-soft text-[var(--brand)]' : 'text-subtle hover:bg-sunken',
                c === 'yearly' && 'border-l border-line')}>
              {c === 'monthly' ? 'Monthly' : 'Yearly · save ~17%'}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-3 mb-5">
        {plans.data?.map((p: any) => {
          const paying = s.gateway === 'razorpay' && !s.cancelled_at && s.status !== 'cancelled';
          const current = paying && p.code === s.plan_code && cycle === s.billing_cycle;
          const price = cycle === 'yearly' ? p.price_yearly_minor : p.price_monthly_minor;
          return (
            <Card key={p.code} className={cx('flex flex-col', current && 'ring-1 ring-[var(--brand)] border-[var(--brand)]')}>
              <div className="p-4 border-b border-line">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[16px] font-semibold text-ink">{p.name}</h3>
                  {current && <Badge tone="brand" dot>current</Badge>}
                </div>
                <p className="mt-2">
                  <span className="text-[26px] font-semibold text-ink tabular">{money(price)}</span>
                  <span className="text-[13px] text-subtle"> per employee/{cycle === 'yearly' ? 'year' : 'month'}</span>
                </p>
                <p className="mt-0.5 text-[12.5px] text-subtle">
                  From {s.min_seats} employees
                </p>
                <p className="text-[12px] text-subtle">Plus 18% GST</p>
              </div>

              <ul className="p-4 space-y-2 grow">
                <PlanFeature ok>{p.limits.clients ? `${p.limits.clients} clients` : 'Unlimited clients'}</PlanFeature>
                <PlanFeature ok>{(p.limits.storage_mb / 1000).toFixed(0)} GB storage</PlanFeature>
                <PlanFeature ok>{p.limits.wa_credits.toLocaleString('en-IN')} WhatsApp credits / month</PlanFeature>
                {Object.entries(FEATURE_LABELS).map(([key, label]) => (
                  <PlanFeature key={key} ok={!!p.features[key]}>{label}</PlanFeature>
                ))}
              </ul>

              <div className="p-4 pt-0">
                {canEdit && (
                  <Button variant={current ? 'secondary' : 'primary'} className="w-full justify-center"
                    onClick={() => setChanging({ plan: p, cycle, seats: seatsNow })}>
                    {current ? `Change seats (${s.seats})` : paying ? `Switch to ${p.name}` : `Subscribe to ${p.name}`}
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </div>

      <Card>
        <CardHeader title="Billing history" subtitle="Subscription invoices for this workspace" />
        {!s.invoices?.length ? (
          <EmptyState compact title="No invoices yet"
            message="Your first subscription invoice appears when the trial converts." />
        ) : (
          <Table>
            <THead>
              <tr><TH width="190px">Number</TH><TH width="180px">Period</TH>
                <TH align="right" width="110px">Amount</TH><TH align="right" width="100px">GST</TH>
                <TH align="right" width="110px">Total</TH><TH width="110px">Status</TH></tr>
            </THead>
            <tbody>
              {s.invoices.map((i: any) => (
                <TR key={i.id}>
                  <TD mono>{i.number}</TD>
                  <TD>
                    <span className="text-muted text-[13px]">
                      {i.period_start ? `${date(i.period_start, 'day')} – ${date(i.period_end)}` : date(i.created_at)}
                    </span>
                  </TD>
                  <TD align="right">{money(i.amount_minor)}</TD>
                  <TD align="right"><span className="text-subtle">{money(i.tax_minor)}</span></TD>
                  <TD align="right" className="font-medium">{money(i.total_minor)}</TD>
                  <TD><StatusBadge status={i.status} /></TD>
                </TR>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {active && <ChangePlanModal change={active} live={s.gateway === 'razorpay' && !s.cancelled_at && s.status !== 'cancelled'} minSeats={Math.max(s.min_seats, usage.users)} onClose={closeChange} />}

      <ConfirmDialog open={cancelOpen} onClose={() => setCancelOpen(false)}
        onConfirm={() => cancel.mutate()} loading={cancel.isPending} danger confirmLabel="Cancel plan"
        title="Cancel this subscription?"
        message={
          <>
            <p>The workspace keeps working until the end of the current period.</p>
            <p className="mt-2">
              After that it becomes read-only, and your data stays exportable for 90 days. Nothing is
              deleted during that window.
            </p>
          </>
        } />
    </>
  );
}

function UsageStat({ label, icon, used, limit, unit }: {
  label: string; icon: React.ReactNode; used: number; limit?: number | null; unit: string;
}) {
  const pct = limit ? (used / limit) * 100 : 0;
  const tone = !limit ? 'brand' : pct >= 90 ? 'negative' : pct >= 75 ? 'warning' : 'positive';
  return (
    <Card className="p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="label-cap truncate">{label}</span>
        <span className="text-subtle shrink-0">{icon}</span>
      </div>
      <p className="mt-1.5 text-[20px] font-semibold text-ink tabular">
        {used.toLocaleString('en-IN')}{unit}
        {limit != null && <span className="text-[13px] font-normal text-subtle"> / {limit.toLocaleString('en-IN')}{unit}</span>}
      </p>
      {limit != null
        ? <Meter value={used} max={limit} tone={tone as any} className="mt-2" />
        : <p className="mt-1 text-[12px] text-subtle">Unlimited on this plan</p>}
    </Card>
  );
}

const PlanFeature = ({ ok, children }: { ok?: boolean; children: React.ReactNode }) => (
  <li className={cx('flex items-start gap-2 text-[13px]', ok ? 'text-muted' : 'text-subtle')}>
    <Check size={14} className={cx('mt-0.5 shrink-0', ok ? 'text-[var(--positive)]' : 'text-line-strong')} />
    <span className={!ok ? 'line-through decoration-1' : ''}>{children}</span>
  </li>
);

/* -------------------------------------------------------------- change plan */
function ChangePlanModal({ change, minSeats, live, onClose }: { change: any; minSeats: number; live: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { refresh } = useAuth();
  const [seatsRaw, setSeatsRaw] = useState(String(change.seats));
  const seats = Math.floor(Number(seatsRaw));
  const validSeats = seats >= minSeats && seats <= 100000;
  const order = { plan_code: change.plan.code, billing_cycle: change.cycle, seats };

  const quote = useQuery({
    queryKey: ['plan-quote', change.plan.code, change.cycle, seats],
    queryFn: () => api.post('/billing/subscription/quote', order).then((r) => r.data),
    enabled: validSeats,
  });

  const apply = useMutation({
    mutationFn: async () => {
      const res: any = await api.post('/billing/subscription/change', order,
        { idempotencyKey: `plan-${change.plan.code}-${change.cycle}-${seats}-${Date.now()}` });
      if (res.data.status !== 'awaiting_payment') return 'updated';
      const signed = await openCheckout({
        key: res.data.checkout.key_id,
        subscription_id: res.data.checkout.subscription_id,
        description: `${change.plan.name} · ${seats} employees · ${change.cycle}`,
      });
      if (!signed) return 'closed';
      let sub: any = (await api.post('/billing/subscription/verify', signed)).data;
      // Razorpay can take a few seconds to confirm; wait so nobody pays twice.
      for (let i = 0; i < 5 && sub.gateway_ref !== signed.razorpay_subscription_id; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        sub = (await api.post('/billing/subscription/verify', signed)).data;
      }
      return 'paid';
    },
    onSuccess: async (outcome) => {
      if (outcome === 'closed') return void toast.info('Payment was not completed. Nothing has changed.', 'Not subscribed');
      toast.success(outcome === 'paid' ? 'Payment set up. Your plan updates as soon as Razorpay confirms it.' : 'Subscription updated.');
      qc.invalidateQueries({ queryKey: ['subscription'] });
      await refresh();
      onClose();
    },
    onError: (e: any) => toast.error(e.message),
  });

  const q = validSeats ? quote.data : undefined;
  const per = change.cycle === 'yearly' ? 'year' : 'month';

  return (
    <Modal open onClose={onClose} title={`${change.plan.name} plan`} subtitle={`Billed ${change.cycle}, renews automatically`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={apply.isPending} disabled={!q}
            onClick={() => apply.mutate()}>
            {live ? 'Apply change now' : 'Continue to payment'}
          </Button>
        </>
      }>
      <div className="space-y-4">
        <Field label="Employees" hint={`At least ${minSeats}`} className="max-w-[180px]">
          <Input type="number" min={minSeats} max={100000} value={seatsRaw} onChange={(e) => setSeatsRaw(e.target.value)} />
        </Field>

        {quote.error && <p className="text-[13px] text-[var(--negative)]">{(quote.error as Error).message}</p>}

        {q && (
          <dl className="rounded-lg border border-line p-3.5 space-y-2 text-[13px]">
            <QuoteRow label={`${q.seats} × ${money(q.unit_minor)}`} value={money(q.taxable_minor)} />
            <QuoteRow label="GST @ 18%" value={money(q.gst_minor)} />
            <div className="flex items-baseline justify-between border-t border-line pt-2 mt-2">
              <dt className="font-semibold text-ink">Every {per}</dt>
              <dd className="text-[19px] font-semibold text-ink tabular">{money(q.total_minor)}</dd>
            </div>
          </dl>
        )}

        {live && (
          <p className="text-[12.5px] text-muted leading-relaxed">
            This changes your existing subscription straight away, without opening the payment window.
            Razorpay may charge or adjust the current period on your saved payment method.
          </p>
        )}

        <p className="text-[12.5px] text-subtle leading-relaxed">
          Payment is set up in Razorpay’s window. During a free trial the first charge waits until the
          trial ends. UPI and bank mandates cannot be edited later: cancel and subscribe again instead.
        </p>
      </div>
    </Modal>
  );
}

const QuoteRow = ({ label, value, tone }: { label: string; value: string; tone?: string }) => (
  <div className="flex items-baseline justify-between gap-3">
    <dt className="text-subtle">{label}</dt>
    <dd className={cx('tabular', tone === 'positive' ? 'text-[var(--positive)]' : 'text-ink')}>{value}</dd>
  </div>
);

function BillingSkeleton() {
  return (
    <div aria-busy="true">
      <Skeleton className="h-8 w-52 mb-6" />
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-4 mb-5">
        {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-24" />)}
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-96" />)}
      </div>
    </div>
  );
}
