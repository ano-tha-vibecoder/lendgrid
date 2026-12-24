'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ApplicationCreateRequest, type ApplicationDto, type BorrowerDto, type ProductDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Grid, Section, SelectField, TextField } from '@/components/form';
import { Alert, PrimaryButton, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatMoney, LABELS } from '@/lib/format';

/** Same wording as the scorecard (packages/scoring CHECKS); scored 1 (poor) to 5 (strong). */
const CHECKS = [
  'Stock seen matches what the applicant described',
  'Keeps a sales book, receipts or supplier invoices',
  'Good standing with neighbours, suppliers or market committee',
  'Household has another steady income',
  'Clear, realistic plan for using the loan',
];
const SECTORS = { veg: 'Vegetables & fruit', grocery: 'Groceries', clothing: 'Clothing', salon: 'Salon & beauty', food: 'Cooked food', hardware: 'Hardware & building', transport: 'Transport / kombi' };
const PREMISES = { mobile: 'Mobile / vendor', stall: 'Market stall', rented: 'Rented shop', owned: 'Own shop' };
const HISTORY = { none: 'New to us', one: 'Repaid 1 loan on time', two: 'Repaid 2+ loans on time', past: 'Was 30+ days late before', now: 'Late with us now' };
const BUREAU = { nofile: 'No bureau file', clean: 'Clean record', adverse: 'Adverse record', writtenoff: 'Written-off debt' };
const SUPPORT = { none: 'None', guarantor: 'Verified guarantor', group: 'Group (joint liability)' };

const num = (s: string) => (s.trim() === '' ? 0 : Number(s));

export default function NewApplicationPage() {
  const router = useRouter();
  const borrowerId = useSearchParams().get('borrower') ?? '';
  const { call, can } = useSession();
  const [borrower, setBorrower] = useState<BorrowerDto | null>(null);
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [productId, setProductId] = useState('');
  const [f, setF] = useState({
    amount: '', term: '', purpose: '', sector: 'veg', tenure: '', premises: 'stall', daily: '', days: '26', stock: '', claim: '', oblig: '', informal: '',
    history: 'none', bureau: 'nofile', support: 'none', mukando: 'no', employer: '', net_monthly_income: '',
  });
  const [checks, setChecks] = useState([3, 3, 3, 3, 3]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));

  useEffect(() => {
    if (!borrowerId) return;
    void call<BorrowerDto>(`/borrowers/${borrowerId}`).then(setBorrower).catch(() => setError('Borrower not found'));
    void call<{ data: ProductDto[] }>('/products?status=active').then((r) => {
      setProducts(r.data);
      setProductId((id) => id || r.data[0]?.id || '');
    });
  }, [call, borrowerId]);

  if (!can('application.write')) return <Alert tone="warn" title="You don't have permission to create applications." />;
  if (!borrowerId) return <Alert tone="warn" title="Start an application from a borrower's page." />;
  if (!borrower) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;

  const product = products.find((p) => p.id === productId);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const body = {
      borrower_id: borrower.id, product_id: productId, amount: f.amount, term: Number(f.term), purpose: f.purpose,
      form: {
        product: product?.segment === 'agri' ? 'agri' : 'trader', sector: f.sector, tenure: num(f.tenure), premises: f.premises, daily: num(f.daily), days: num(f.days),
        stock: num(f.stock), claim: num(f.claim), oblig: num(f.oblig), informal: num(f.informal), history: f.history, bureau: f.bureau, support: f.support,
        mukando: f.mukando, checks,
        ...(f.employer.trim() ? { employer: f.employer.trim() } : {}),
        ...(f.net_monthly_income.trim() ? { net_monthly_income: f.net_monthly_income.trim() } : {}),
      },
    };
    const parsed = ApplicationCreateRequest.safeParse(body);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path.at(-1))] ??= i.message;
      setErrors(next);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      const app = await call<ApplicationDto>('/applications', { method: 'POST', body: parsed.data });
      router.push(`/applications/${app.id}`);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrors(Object.fromEntries((err.problem.errors ?? []).map((i) => [i.path, i.message])));
        setError(err.problem.detail ? `${err.problem.title}. ${err.problem.detail}` : err.problem.title);
      } else setError('Something went wrong.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Link href={`/borrowers/${borrower.id}`} className="text-sm font-semibold text-forest-700 hover:underline">← {borrower.display_name}</Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">New application</h1>
      <p className="mb-6 mt-1 text-sm text-muted">Saved as a draft. Submit it when the borrower has consented and their photos are uploaded.</p>
      <form onSubmit={submit} noValidate className="space-y-6">
        {error ? <Alert tone="danger" title={error} /> : null}
        <Section title="Loan">
          <Grid>
            <SelectField label="Product" value={productId} onChange={setProductId} options={Object.fromEntries(products.map((p) => [p.id, `${p.name} (${p.currency})`]))} />
            <TextField label={`Amount (${product?.currency ?? ''})`} value={f.amount} onChange={set('amount')} error={errors.amount} inputMode="decimal"
              hint={product ? `${formatMoney(product.min_amount, product.currency)}–${formatMoney(product.max_amount, product.currency)}` : undefined} />
            <TextField label={`Term (${product ? LABELS.unit[product.term_unit] : ''})`} value={f.term} onChange={set('term')} error={errors.term} inputMode="numeric"
              hint={product ? `${product.min_term}–${product.max_term}` : undefined} />
            <TextField label="What is the loan for?" value={f.purpose} onChange={set('purpose')} error={errors.purpose} wide />
          </Grid>
        </Section>
        <Section title="Business (what you saw)">
          <Grid>
            <SelectField label="Sector" value={f.sector} onChange={set('sector')} options={SECTORS} />
            <SelectField label="Premises" value={f.premises} onChange={set('premises')} options={PREMISES} />
            <TextField label="Months trading" value={f.tenure} onChange={set('tenure')} error={errors.tenure} inputMode="numeric" />
            <TextField label="Daily sales (USD)" value={f.daily} onChange={set('daily')} error={errors.daily} inputMode="decimal" />
            <TextField label="Trading days a month" value={f.days} onChange={set('days')} error={errors.days} inputMode="numeric" />
            <TextField label="Stock value (USD)" value={f.stock} onChange={set('stock')} error={errors.stock} inputMode="decimal" />
            <TextField label="Monthly profit they claim (USD)" value={f.claim} onChange={set('claim')} error={errors.claim} inputMode="decimal" />
          </Grid>
        </Section>
        <Section title="Obligations and history">
          <Grid>
            <TextField label="Other loan repayments a month (USD)" value={f.oblig} onChange={set('oblig')} error={errors.oblig} inputMode="decimal" />
            <TextField label="Informal debts a month (USD)" value={f.informal} onChange={set('informal')} error={errors.informal} inputMode="decimal" />
            <SelectField label="History with us" value={f.history} onChange={set('history')} options={HISTORY} />
            <SelectField label="Credit bureau" value={f.bureau} onChange={set('bureau')} options={BUREAU} />
            <SelectField label="Guarantor or group" value={f.support} onChange={set('support')} options={SUPPORT} />
            <SelectField label="Saves in a mukando" value={f.mukando} onChange={set('mukando')} options={{ no: 'No', yes: 'Yes' }} />
          </Grid>
          <p className="mt-3 text-xs text-muted">The bureau answer is only used if the borrower has consented to a bureau check.</p>
        </Section>
        <Section title="Salary (if employed)">
          <Grid>
            <TextField label="Employer" value={f.employer} onChange={set('employer')} error={errors.employer} />
            <TextField label={`Take-home pay a month (${product?.currency ?? 'USD'})`} value={f.net_monthly_income} onChange={set('net_monthly_income')} error={errors.net_monthly_income} inputMode="decimal" />
          </Grid>
          <p className="mt-3 text-xs text-muted">Not scored. Only compared with a payslip, if one is read during verification.</p>
        </Section>
        <Section title="Site checks (1 poor – 5 strong)">
          <div className="space-y-3">
            {CHECKS.map((label, i) => (
              <div key={label} className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm">{label}</span>
                <div role="radiogroup" aria-label={label} className="flex gap-1">
                  {[1, 2, 3, 4, 5].map((v) => (
                    <button key={v} type="button" role="radio" aria-checked={checks[i] === v} onClick={() => setChecks((c) => c.map((x, j) => (j === i ? v : x)))}
                      className={`size-9 rounded-lg text-sm font-semibold ${checks[i] === v ? 'bg-forest-800 text-white' : 'border border-line-strong hover:bg-canvas'}`}>
                      {v}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Section>
        <div className="flex justify-end">
          <PrimaryButton type="submit" loading={saving} className="sm:w-auto" arrow>Save draft</PrimaryButton>
        </div>
      </form>
    </>
  );
}
