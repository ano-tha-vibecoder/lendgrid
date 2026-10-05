import { useCallback, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import type { PulledBorrowerDto } from '@lendgrid/schemas';
import type { OutboxFile, OutboxMutation } from '@lendgrid/sync-client';
import { appSync } from '../../src/lib/sync';
import { Banner, Button, Card, colors, styles } from '../../src/ui';

const STATUS: Record<OutboxMutation['status'], string> = { pending: 'Waiting to sync', applied: 'Synced', rejected: 'Not accepted' };
const LABEL: Record<string, string> = {
  'borrower.create': 'Borrower record', 'consent.capture': 'Consent', 'business.upsert': 'Business profile', 'farm.upsert': 'Farm profile',
  'application.create': 'Loan application', 'application.submit': 'Application submitted',
};

export default function BorrowerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [synced, setSynced] = useState<PulledBorrowerDto | null>(null);
  const [changes, setChanges] = useState<OutboxMutation[]>([]);
  const [files, setFiles] = useState<OutboxFile[]>([]);

  useFocusEffect(
    useCallback(() => {
      void (async () => {
        const { store } = await appSync();
        setSynced((await store.syncedBorrowers()).find((b) => b.id === id) ?? null);
        const all = await store.allMutations();
        const mine = all.filter((m) => m.payload.id === id || m.payload.borrower_id === id);
        const appIds = new Set(mine.filter((m) => m.type === 'application.create').map((m) => String(m.payload.id)));
        setChanges([...mine, ...all.filter((m) => m.type === 'application.submit' && appIds.has(String(m.payload.application_id)))]);
        setFiles(await store.filesFor(id));
      })();
    }, [id]),
  );

  const create = changes.find((m) => m.type === 'borrower.create' && m.payload.id === id);
  const draft = create?.payload as { first_name?: string; last_name?: string; district?: string } | undefined;
  const name = synced?.display_name ?? (draft ? `${draft.first_name ?? ''} ${draft.last_name ?? ''}`.trim() : 'Borrower');
  const rejected = changes.filter((m) => m.status === 'rejected');

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.h1}>{name}</Text>
      <Text style={[styles.muted, { marginBottom: 14 }]}>{synced ? [synced.district, synced.phone].filter(Boolean).join(' · ') : (draft?.district ?? 'Captured on this phone')}</Text>
      <View style={{ marginBottom: 12 }}>
        <Button title="New loan application" onPress={() => router.push(`/application/new?borrower=${id}`)} />
      </View>
      {rejected.map((m) => (
        <Banner key={m.mutation_id} tone="danger">
          {LABEL[m.type] ?? m.type}: {m.error?.message ?? 'not accepted'}
        </Banner>
      ))}
      {synced ? (
        <Card title="On the server">
          <Text style={{ color: colors.ink }}>KYC: {synced.kyc_status.replace('_', ' ')}</Text>
          <Text style={{ color: colors.ink }}>Phone verified: {synced.phone_verified ? 'yes' : 'no'}</Text>
        </Card>
      ) : null}
      <Card title="Changes from this phone">
        {changes.length === 0 ? <Text style={styles.muted}>None.</Text> : null}
        {changes.map((m) => (
          <View key={m.mutation_id} style={[styles.row, { justifyContent: 'space-between', marginBottom: 6 }]}>
            <Text style={{ color: colors.ink }}>
              {LABEL[m.type] ?? m.type}
              {m.type === 'consent.capture' ? ` (${String((m.payload.consent as { purpose: string }).purpose).replace('_', ' ')})` : ''}
            </Text>
            <Text style={{ color: m.status === 'rejected' ? colors.danger : m.status === 'applied' ? colors.forest700 : colors.warn, fontWeight: '600' }}>{STATUS[m.status]}</Text>
          </View>
        ))}
      </Card>
      <Card title="Photos">
        {files.length === 0 ? <Text style={styles.muted}>No photos.</Text> : null}
        {files.map((f) => (
          <View key={f.id} style={[styles.row, { justifyContent: 'space-between', marginBottom: 6 }]}>
            <Text style={{ color: colors.ink }}>{f.kind.replace('_', ' ')}</Text>
            <Text style={{ color: f.status === 'rejected' ? colors.danger : f.status === 'uploaded' ? colors.forest700 : colors.warn, fontWeight: '600' }}>
              {f.status === 'uploaded' ? 'Uploaded' : f.status === 'rejected' ? `Not uploaded (${f.error ?? 'rejected'})` : 'Waiting'}
            </Text>
          </View>
        ))}
      </Card>
    </ScrollView>
  );
}
