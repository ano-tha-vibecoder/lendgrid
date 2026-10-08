import { useCallback, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import * as Location from 'expo-location';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { uuidv7 } from 'uuidv7';
import { CollectionActionRequest, PromiseToPayRequest, type CaseSummaryDto } from '@lendgrid/schemas';
import type { OutboxMutation } from '@lendgrid/sync-client';
import { appSync, syncNow } from '../../src/lib/sync';
import { Banner, Button, Card, colors, Field, styles } from '../../src/ui';

const OUTCOMES = [
  ['no_answer', 'No answer'], ['not_home', 'Not at home'], ['ptp', 'Promised to pay'], ['paid', 'Says paid'], ['refused', 'Refused'], ['dispute', 'Disputes'], ['wrong_number', 'Wrong number'],
] as const;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date());

/** One case: log a visit or call (with GPS for visits) and record a promise to pay, offline. */
export default function CaseScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [c, setCase] = useState<CaseSummaryDto | null>(null);
  const [mine, setMine] = useState<OutboxMutation[]>([]);
  const [type, setType] = useState<'visit' | 'call'>('visit');
  const [outcome, setOutcome] = useState<(typeof OUTCOMES)[number][0]>('not_home');
  const [note, setNote] = useState('');
  const [amount, setAmount] = useState('');
  const [promisedOn, setPromisedOn] = useState(today());
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => void (async () => {
    const { store } = await appSync();
    setCase((await store.worklist()).find((x) => x.id === id) ?? null);
    setMine((await store.allMutations()).filter((m) => m.payload.case_id === id));
  })(), [id]);
  useFocusEffect(load);

  const capture = async (kind: 'collection_action.create' | 'ptp.create', payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      const { engine } = await appSync();
      await engine.capture(kind, { id: uuidv7(), case_id: id, ...payload });
      void syncNow();
      load();
    } finally {
      setBusy(false);
    }
  };

  const logContact = async () => {
    let gps: { lat: number; lng: number } | undefined;
    if (type === 'visit') {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.granted) {
        const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        gps = { lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) };
      } else setNotice('Location permission is off; the visit was saved without GPS.');
    }
    const parsed = CollectionActionRequest.safeParse({ type, outcome, ...(note.trim() ? { note: note.trim() } : {}), ...(gps ? { gps } : {}), performed_at: new Date().toISOString() });
    if (!parsed.success) return setNotice(parsed.error.issues[0]?.message ?? 'Check the form');
    await capture('collection_action.create', { action: parsed.data });
    setNote('');
  };

  const promise = async () => {
    const parsed = PromiseToPayRequest.safeParse({ amount, promised_on: promisedOn });
    if (!parsed.success) return setNotice(parsed.error.issues[0]?.message ?? 'Check the amount and date');
    await capture('ptp.create', { promise: parsed.data });
    setAmount('');
  };

  if (!c) return <View style={styles.screen}><View style={styles.content}><Text style={styles.muted}>This case is not on your list any more.</Text><Button title="Back" kind="secondary" onPress={() => router.back()} /></View></View>;
  const money = (d: string) => `${c.loan.currency === 'USD' ? 'US$' : 'ZiG '}${d}`;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.h1}>{c.borrower.name}</Text>
      <Text style={[styles.muted, { marginBottom: 12 }]}>{c.loan.loan_number} · {c.days_past_due} days late · {money(c.overdue)} overdue</Text>
      {notice ? <Banner tone="warn">{notice}</Banner> : null}
      {mine.filter((m) => m.status === 'rejected').map((m) => <Banner key={m.mutation_id} tone="danger">Not accepted: {m.error?.message ?? 'rejected'}</Banner>)}

      <Card title="Log a contact">
        <View style={[styles.row, { marginBottom: 8 }]}>
          {(['visit', 'call'] as const).map((t) => <Chip key={t} on={type === t} label={t === 'visit' ? 'Visit' : 'Call'} onPress={() => setType(t)} />)}
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {OUTCOMES.map(([k, label]) => <Chip key={k} on={outcome === k} label={label} onPress={() => setOutcome(k)} />)}
        </View>
        <Field label="Note" value={note} onChangeText={setNote} placeholder="What was said (no third-party details)" multiline />
        <Button title={type === 'visit' ? 'Save visit (with GPS)' : 'Save call'} onPress={() => void logContact()} busy={busy} />
      </Card>

      <Card title="Promise to pay">
        {c.open_promise ? <Text style={[styles.muted, { marginBottom: 8 }]}>Open promise: {money(c.open_promise.amount)} by {c.open_promise.promised_on}. A new one replaces it.</Text> : null}
        <Field label={`Amount (${c.loan.currency})`} value={amount} onChangeText={(v) => setAmount(v.replace(/[^\d.]/g, ''))} keyboardType="decimal-pad" />
        <Field label="By (YYYY-MM-DD, within 30 days)" value={promisedOn} onChangeText={setPromisedOn} />
        <Button title="Record promise" onPress={() => void promise()} busy={busy} disabled={!amount} />
      </Card>

      <Card title="From this phone">
        {mine.length === 0 ? <Text style={styles.muted}>Nothing yet.</Text> : null}
        {mine.map((m) => (
          <View key={m.mutation_id} style={[styles.row, { justifyContent: 'space-between', marginBottom: 6 }]}>
            <Text style={{ color: colors.ink }}>{m.type === 'ptp.create' ? 'Promise to pay' : 'Contact'}</Text>
            <Text style={{ color: m.status === 'rejected' ? colors.danger : m.status === 'applied' ? colors.forest700 : colors.warn, fontWeight: '600' }}>
              {m.status === 'applied' ? 'Synced' : m.status === 'rejected' ? 'Not accepted' : 'Waiting to sync'}
            </Text>
          </View>
        ))}
      </Card>
    </ScrollView>
  );
}

function Chip({ on, label, onPress }: { on: boolean; label: string; onPress(): void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: on }}
      style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: on ? colors.forest800 : colors.forest50 }}>
      <Text style={{ color: on ? '#fff' : colors.forest800, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );
}
