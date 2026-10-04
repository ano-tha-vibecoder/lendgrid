import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Switch, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { uuidv7 } from 'uuidv7';
import { ApplicationCreateRequest, type ProductDto } from '@lendgrid/schemas';
import { appSync, syncNow } from '../../src/lib/sync';
import { Banner, Button, Card, colors, Field, styles } from '../../src/ui';

/** Same wording as the scorecard's site checks (packages/scoring CHECKS). */
const CHECKS = ['Stock matches what they described', 'Keeps a sales book or receipts', 'Good standing at the market', 'Household has another income', 'Clear plan for the loan'];
const PREMISES = [['mobile', 'Mobile'], ['stall', 'Stall'], ['rented', 'Rented shop'], ['owned', 'Own shop']] as const;

function Choice<T extends string>({ options, value, onChange }: { options: readonly (readonly [T, string])[]; value: T; onChange(v: T): void }) {
  return (
    <View style={[styles.row, { flexWrap: 'wrap', marginBottom: 14 }]}>
      {options.map(([v, label]) => (
        <Pressable key={v} onPress={() => onChange(v)} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: value === v ? colors.forest800 : colors.line, backgroundColor: value === v ? colors.forest800 : colors.surface }}>
          <Text style={{ color: value === v ? '#fff' : colors.ink, fontWeight: '600' }}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export default function NewApplicationScreen() {
  const { borrower } = useLocalSearchParams<{ borrower: string }>();
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [productId, setProductId] = useState('');
  const [f, setF] = useState({ amount: '', term: '', purpose: '', tenure: '', daily: '', days: '26', stock: '' });
  const [premises, setPremises] = useState<'mobile' | 'stall' | 'rented' | 'owned'>('stall');
  const [checks, setChecks] = useState([3, 3, 3, 3, 3]);
  const [submitNow, setSubmitNow] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));

  useEffect(() => {
    void appSync().then(async ({ store }) => {
      const live = await store.liveProducts();
      setProducts(live);
      setProductId((id) => id || live[0]?.id || '');
    });
  }, []);

  const product = products.find((p) => p.id === productId);
  const save = async () => {
    const id = uuidv7();
    const n = (s: string) => (s.trim() === '' ? 0 : Number(s));
    const body = {
      borrower_id: borrower, product_id: productId, amount: f.amount.trim(), term: Number(f.term), purpose: f.purpose,
      form: { product: product?.segment === 'agri' ? 'agri' : 'trader', tenure: n(f.tenure), premises, daily: n(f.daily), days: n(f.days), stock: n(f.stock), checks },
    };
    const parsed = ApplicationCreateRequest.safeParse(body);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[String(i.path.at(-1))] ??= i.message;
      setErrors(next);
      return;
    }
    setBusy(true);
    try {
      const { engine } = await appSync();
      await engine.capture('application.create', { id, ...parsed.data });
      if (submitNow) await engine.capture('application.submit', { application_id: id });
      void syncNow();
      router.back();
    } finally {
      setBusy(false);
    }
  };

  if (!products.length) {
    return (
      <View style={[styles.screen, styles.content]}>
        <Banner tone="warn">No loan products on this phone yet. Sync once with a connection to download them.</Banner>
      </View>
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Card title="Product">
        <Choice options={products.map((p) => [p.id, `${p.name} (${p.currency})`] as const)} value={productId} onChange={setProductId} />
        {product ? (
          <Text style={[styles.muted, { marginBottom: 10 }]}>
            {product.currency} {product.min_amount}–{product.max_amount}, {product.min_term}–{product.max_term} {product.term_unit}s
          </Text>
        ) : null}
        <Field label={`Amount (${product?.currency ?? ''})`} value={f.amount} onChangeText={set('amount')} error={errors.amount} keyboardType="decimal-pad" />
        <Field label={`Term (${product?.term_unit ?? ''}s)`} value={f.term} onChangeText={set('term')} error={errors.term} keyboardType="number-pad" />
        <Field label="What is the loan for?" value={f.purpose} onChangeText={set('purpose')} error={errors.purpose} />
      </Card>
      <Card title="Business (what you saw)">
        <Choice options={PREMISES} value={premises} onChange={(v) => setPremises(v as typeof premises)} />
        <Field label="Months trading" value={f.tenure} onChangeText={set('tenure')} error={errors.tenure} keyboardType="number-pad" />
        <Field label="Daily sales (USD)" value={f.daily} onChangeText={set('daily')} error={errors.daily} keyboardType="decimal-pad" />
        <Field label="Trading days a month" value={f.days} onChangeText={set('days')} error={errors.days} keyboardType="number-pad" />
        <Field label="Stock value (USD)" value={f.stock} onChangeText={set('stock')} error={errors.stock} keyboardType="decimal-pad" />
      </Card>
      <Card title="Site checks (1 poor – 5 strong)">
        {CHECKS.map((label, i) => (
          <View key={label} style={{ marginBottom: 10 }}>
            <Text style={{ color: colors.ink, marginBottom: 6 }}>{label}</Text>
            <Choice options={[1, 2, 3, 4, 5].map((v) => [String(v), String(v)] as const)} value={String(checks[i])} onChange={(v) => setChecks((c) => c.map((x, j) => (j === i ? Number(v) : x)))} />
          </View>
        ))}
      </Card>
      <Card>
        <View style={[styles.row, { justifyContent: 'space-between' }]}>
          <Text style={{ color: colors.ink, flex: 1 }}>Submit for verification when it syncs</Text>
          <Switch value={submitNow} onValueChange={setSubmitNow} trackColor={{ true: colors.forest700, false: colors.line }} />
        </View>
      </Card>
      <Button title="Save application" onPress={save} busy={busy} />
    </ScrollView>
  );
}
