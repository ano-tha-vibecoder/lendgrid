'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { BorrowerCreateRequest, type BorrowerCreatedDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { FieldError, Grid, Section, SelectField, TextField } from '@/components/form';
import { Alert, PrimaryButton } from '@/components/ui';
import { ApiError } from '@/lib/api';

type Kind = 'individual' | 'business' | 'group';

const SECTORS = {
  retail_food: 'Retail – food & vegetables', retail_clothing: 'Retail – clothing', retail_hardware: 'Retail – hardware', retail_general: 'Retail – general',
  services_salon: 'Salon & beauty', services_repair: 'Repairs', food_vending: 'Food vending', transport: 'Transport', manufacturing_small: 'Small manufacturing',
  agri_trading: 'Agri trading', other: 'Other',
} as const;
const PREMISES = { market_stall: 'Market stall', home: 'Home', shop_rented: 'Shop (rented)', shop_owned: 'Shop (owned)', mobile: 'Mobile / vendor', other: 'Other' } as const;

export default function NewBorrowerPage() {
  const router = useRouter();
  const { call, can } = useSession();
  const [kind, setKind] = useState<Kind>('individual');
  const [f, setF] = useState({
    first_name: '', last_name: '', date_of_birth: '', gender: 'undisclosed', national_id: '', phone: '', district: '', address: '',
    preferred_language: 'en', business_name: '', has_business: true, sector: 'retail_food', premises: 'market_stall', daily_sales: '',
    group_name: '', liability: 'joint', meeting_day: 'thu',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof f, v: string | boolean) => setF((s) => ({ ...s, [k]: v }));
  const blank = (s: string) => (s.trim() ? s : null);

  if (!can('borrower.write')) return <Alert tone="warn" title="You don't have permission to onboard borrowers." />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setDuplicate(null);
    const business = { sector: f.sector, premises: f.premises, verified_daily_sales: blank(f.daily_sales) };
    const common = { phone: blank(f.phone), district: blank(f.district), address: blank(f.address), preferred_language: f.preferred_language };
    const body =
      kind === 'individual'
        ? { type: kind, first_name: f.first_name, last_name: f.last_name, date_of_birth: f.date_of_birth, gender: f.gender, national_id: blank(f.national_id), business: f.has_business ? business : null, ...common }
        : kind === 'business'
          ? { type: kind, business_name: f.business_name, business: { ...business, name: f.business_name }, ...common }
          : { type: kind, group_name: f.group_name, liability: f.liability, meeting_day: f.meeting_day, ...common };
    const parsed = BorrowerCreateRequest.safeParse(body);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[i.path.join('.') === 'business.verified_daily_sales' ? 'daily_sales' : String(i.path[0])] ??= i.message;
      setErrors(next);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      const res = await call<BorrowerCreatedDto>('/borrowers', { method: 'POST', body: parsed.data });
      router.push(`/borrowers/${res.borrower.id}${res.possible_duplicates.length ? '?duplicates=1' : ''}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DUPLICATE_BORROWER') setDuplicate(err.problem.errors?.[0]?.message ?? null);
      else if (err instanceof ApiError) {
        const next: Record<string, string> = {};
        for (const i of err.problem.errors ?? []) next[i.path.split('.')[0]!] ??= i.message;
        setErrors(next);
        setFormError(err.problem.title);
      } else setFormError('Something went wrong. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Link href="/borrowers" className="text-sm font-semibold text-forest-700 hover:underline">← Borrowers</Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">New borrower</h1>
      <p className="mt-1 mb-6 text-sm text-muted">After saving, capture consent, photograph the ID and verify the phone number.</p>

      <form onSubmit={submit} noValidate className="space-y-6">
        {formError ? <Alert tone="danger" title={formError} /> : null}
        {duplicate ? (
          <Alert tone="warn" title="A borrower with this ID number already exists">
            <Link href={`/borrowers/${duplicate}`} className="font-semibold underline">Open the existing record</Link> instead of creating a second one.
          </Alert>
        ) : null}

        <div role="radiogroup" aria-label="Borrower type" className="inline-flex rounded-xl border border-line-strong bg-surface p-1">
          {(['individual', 'business', 'group'] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => setKind(k)}
              className={`rounded-lg px-4 py-1.5 text-sm font-semibold capitalize transition ${kind === k ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-canvas'}`}>
              {k}
            </button>
          ))}
        </div>

        {kind === 'individual' ? (
          <Section title="Identity">
            <Grid>
              <TextField label="First name" value={f.first_name} onChange={(v) => set('first_name', v)} error={errors.first_name} />
              <TextField label="Surname" value={f.last_name} onChange={(v) => set('last_name', v)} error={errors.last_name} />
              <TextField label="Date of birth" type="date" value={f.date_of_birth} onChange={(v) => set('date_of_birth', v)} error={errors.date_of_birth} />
              <TextField label="National ID number" value={f.national_id} onChange={(v) => set('national_id', v)} error={errors.national_id} placeholder="63-123456 A 78" />
              <SelectField label="Gender" value={f.gender} onChange={(v) => set('gender', v)} options={{ undisclosed: 'Prefer not to say', female: 'Female', male: 'Male', other: 'Other' }} />
            </Grid>
            <p className="mt-3 text-xs text-muted">Gender is recorded only to check that lending is fair across groups. It is never used to score anyone.</p>
          </Section>
        ) : kind === 'business' ? (
          <Section title="Business">
            <Grid>
              <TextField label="Business name" value={f.business_name} onChange={(v) => set('business_name', v)} error={errors.business_name} wide />
            </Grid>
          </Section>
        ) : (
          <Section title="Group">
            <Grid>
              <TextField label="Group name" value={f.group_name} onChange={(v) => set('group_name', v)} error={errors.group_name} wide />
              <SelectField label="Liability" value={f.liability} onChange={(v) => set('liability', v)} options={{ joint: 'Joint', individual_with_guarantee: 'Individual with guarantee' }} />
              <SelectField label="Meets on" value={f.meeting_day} onChange={(v) => set('meeting_day', v)} options={{ mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' }} />
            </Grid>
            <p className="mt-3 text-xs text-muted">Add members from the group's page once it is saved.</p>
          </Section>
        )}

        <Section title="Contact">
          <Grid>
            <TextField label="Mobile number" value={f.phone} onChange={(v) => set('phone', v)} error={errors.phone} placeholder="0771 234 567" />
            <TextField label="District" value={f.district} onChange={(v) => set('district', v)} />
            <TextField label="Address or landmark" value={f.address} onChange={(v) => set('address', v)} wide />
            <SelectField label="SMS language" value={f.preferred_language} onChange={(v) => set('preferred_language', v)} options={{ en: 'English', sn: 'Shona', nd: 'Ndebele' }} />
          </Grid>
        </Section>

        {kind !== 'group' ? (
          <Section title="Business activity">
            {kind === 'individual' ? (
              <label className="mb-4 inline-flex items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 accent-forest-700" checked={f.has_business} onChange={(e) => set('has_business', e.target.checked)} />
                Runs a business
              </label>
            ) : null}
            {kind === 'business' || f.has_business ? (
              <Grid>
                <SelectField label="Sector" value={f.sector} onChange={(v) => set('sector', v)} options={SECTORS} />
                <SelectField label="Premises" value={f.premises} onChange={(v) => set('premises', v)} options={PREMISES} />
                <TextField label="Daily sales seen by officer (USD)" value={f.daily_sales} onChange={(v) => set('daily_sales', v)} error={errors.daily_sales} inputMode="decimal" />
              </Grid>
            ) : null}
            <FieldError message={errors.business} />
          </Section>
        ) : null}

        <div className="flex justify-end">
          <PrimaryButton type="submit" loading={saving} className="sm:w-auto" arrow>Save borrower</PrimaryButton>
        </div>
      </form>
    </>
  );
}
