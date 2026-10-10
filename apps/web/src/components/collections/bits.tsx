'use client';

import { useState } from 'react';
import type { ArrearsBucketDto, CaseStatusDto, NotificationDto } from '@lendgrid/schemas';
import { formatDate } from '@/lib/format';

const BUCKET_STYLE: Record<ArrearsBucketDto, string> = {
  '0': 'bg-forest-50 text-forest-800 ring-forest-100',
  '1-7': 'bg-warn-soft text-warn ring-gold-400/40',
  '8-30': 'bg-warn-soft text-warn ring-gold-400/60',
  '31-60': 'bg-danger-soft text-danger ring-danger/20',
  '61-90': 'bg-danger-soft text-danger ring-danger/30',
  '90+': 'bg-danger text-white ring-danger',
};

/** What the SMS provider reported after sending. */
const DELIVERY: Record<string, string> = { delivered: ' · delivered', failed: ' · not delivered', submitted: ' · with the network', queued: ' · with the network' };

export function BucketPill({ bucket, dpd }: { bucket: ArrearsBucketDto; dpd: number }) {
  return (
    <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${BUCKET_STYLE[bucket]}`}>
      {bucket === '0' ? 'Current' : `${dpd} day${dpd === 1 ? '' : 's'} late`}
    </span>
  );
}

export const CASE_STATUS_LABEL: Record<CaseStatusDto, string> = { open: 'Open', ptp: 'Promise to pay', escalated: 'Field visit', legal: 'Legal', resolved: 'Resolved' };
export const ACTION_LABEL = { call: 'Call', sms: 'SMS', visit: 'Visit', whatsapp: 'WhatsApp', letter: 'Letter' } as const;
export const OUTCOME_LABEL = {
  no_answer: 'No answer', ptp: 'Promised to pay', paid: 'Says paid', refused: 'Refused', wrong_number: 'Wrong number', dispute: 'Disputes', not_home: 'Not at home', other: 'Other',
} as const;
export const TEMPLATE_LABEL: Record<string, string> = {
  REMINDER_BEFORE: '3 days before', REMINDER_DUE: 'Due day', REMINDER_LATE: 'Day after', REMINDER_ARREARS: 'A week late',
};
const SUPPRESSED: Record<string, string> = {
  outside_hours: 'held back: could not go out within contact hours', frequency_cap: 'held back: contact limit reached', consent_revoked: 'held back: consent withdrawn',
  no_verified_phone: 'held back: no verified number', reminders_off: 'held back: reminders off', paid: 'not needed: already paid',
};

/** Newest first; long histories (a loan months in arrears) are folded to the latest few. */
export function NotificationList({ items, show = 6 }: { items: NotificationDto[]; show?: number }) {
  const [all, setAll] = useState(false);
  if (!items.length) return <p className="text-sm text-muted">No automated messages yet.</p>;
  const sent = items.filter((n) => n.status === 'sent').length;
  const held = items.filter((n) => n.status === 'suppressed').length;
  return (
    <>
    <p className="mb-2 text-xs text-muted">{sent} sent · {held} held back by the contact rules</p>
    <ul className="space-y-2 text-sm">
      {(all ? items : items.slice(0, show)).map((n) => (
        <li key={n.id} className="rounded-xl border border-line p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold">{TEMPLATE_LABEL[n.template_code] ?? n.template_code} · {n.language.toUpperCase()}</span>
            <span className={n.status === 'sent' ? 'font-semibold text-forest-700' : n.status === 'queued' ? 'text-warn' : 'text-muted'}>
              {n.status === 'sent' ? `Sent ${formatDate(n.sent_at!)}${DELIVERY[n.delivery_status ?? ''] ?? ''}` : n.status === 'queued' ? `Queued for ${formatDate(n.scheduled_for)}` : n.status === 'suppressed' ? SUPPRESSED[n.suppression_reason ?? ''] ?? 'held back' : n.status}
            </span>
          </div>
          <p className="mt-1 text-ink-soft [overflow-wrap:anywhere]">{n.body}</p>
        </li>
      ))}
    </ul>
    {items.length > show ? (
      <button type="button" onClick={() => setAll(!all)} className="mt-2 text-sm font-semibold text-forest-700 hover:underline">
        {all ? 'Show fewer' : `Show all ${items.length}`}
      </button>
    ) : null}
    </>
  );
}
