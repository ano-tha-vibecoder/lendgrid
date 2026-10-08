import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native';
import { Redirect, router, useFocusEffect } from 'expo-router';
import type { SyncReport } from '@lendgrid/sync-client';
import { hasSession } from '../src/lib/auth';
import { appSync, onSync, syncNow } from '../src/lib/sync';
import { Banner, Button, colors, styles } from '../src/ui';

interface Row {
  id: string;
  name: string;
  detail: string;
  state: 'synced' | 'waiting' | 'rejected';
}

/** Officer's borrowers: synced ones from the last pull, plus offline captures still in the outbox. */
async function loadRows(): Promise<{ rows: Row[]; waiting: number; rejected: number }> {
  const { store } = await appSync();
  const [synced, outbox] = await Promise.all([store.syncedBorrowers(), store.allMutations()]);
  const syncedIds = new Set(synced.map((b) => b.id));
  const local: Row[] = outbox
    .filter((m) => m.type === 'borrower.create' && m.status !== 'applied' && !syncedIds.has(String(m.payload.id)))
    .map((m) => {
      const p = m.payload as { id: string; first_name?: string; last_name?: string; business_name?: string; group_name?: string; district?: string | null };
      return {
        id: p.id,
        name: p.first_name ? `${p.first_name} ${p.last_name ?? ''}`.trim() : (p.business_name ?? p.group_name ?? 'Borrower'),
        detail: m.status === 'rejected' ? (m.error?.message ?? 'Rejected') : `Captured offline${p.district ? ` · ${p.district}` : ''}`,
        state: m.status === 'rejected' ? 'rejected' : 'waiting',
      };
    });
  const rows: Row[] = [
    ...local,
    ...synced.map((b) => ({ id: b.id, name: b.display_name, detail: [b.district, b.phone].filter(Boolean).join(' · '), state: 'synced' as const })),
  ];
  return { rows, waiting: outbox.filter((m) => m.status === 'pending').length, rejected: local.filter((r) => r.state === 'rejected').length };
}

export default function BorrowersScreen() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [data, setData] = useState<{ rows: Row[]; waiting: number; rejected: number }>({ rows: [], waiting: 0, rejected: 0 });
  const [report, setReport] = useState<SyncReport | null>(null);
  const [syncing, setSyncing] = useState(false);

  const refresh = useCallback(() => void loadRows().then(setData), []);
  useEffect(() => void hasSession().then(setSignedIn), []);
  useFocusEffect(refresh);
  useEffect(
    () =>
      onSync((r) => {
        setReport(r);
        if (r?.wiped) setSignedIn(false);
        refresh();
      }),
    [refresh],
  );

  if (signedIn === false) return <Redirect href="/login" />;

  const sync = async () => {
    setSyncing(true);
    try {
      await syncNow();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <View style={styles.screen}>
      <FlatList
        contentContainerStyle={styles.content}
        data={data.rows}
        keyExtractor={(r) => r.id}
        refreshControl={<RefreshControl refreshing={syncing} onRefresh={sync} />}
        ListHeaderComponent={
          <View style={{ marginBottom: 12 }}>
            {report?.offline ? <Banner tone="warn">No connection. {data.waiting} change(s) will sync when you are back online.</Banner> : null}
            {!report?.offline && data.waiting > 0 ? <Banner tone="info">{data.waiting} change(s) waiting to sync.</Banner> : null}
            {data.rejected > 0 ? <Banner tone="danger">{data.rejected} borrower(s) were not accepted. Open them to see why.</Banner> : null}
            <View style={[styles.row, { marginBottom: 4 }]}>
              <View style={{ flex: 1 }}>
                <Button title="New borrower" onPress={() => router.push('/borrower/new')} />
              </View>
              <View style={{ width: 110 }}>
                <Button title="Sync" kind="secondary" onPress={sync} busy={syncing} />
              </View>
            </View>
            <View style={{ marginTop: 8 }}>
              <Button title="Collections worklist" kind="secondary" onPress={() => router.push('/collections')} />
            </View>
          </View>
        }
        ListEmptyComponent={<Text style={[styles.muted, { textAlign: 'center', marginTop: 40 }]}>No borrowers yet. Pull down to sync.</Text>}
        renderItem={({ item }) => (
          <Pressable onPress={() => router.push(`/borrower/${item.id}`)} style={({ pressed }) => [styles.card, { marginBottom: 8, opacity: pressed ? 0.8 : 1 }]}>
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: '700', fontSize: 16, color: colors.ink }}>{item.name}</Text>
                <Text style={styles.muted}>{item.detail}</Text>
              </View>
              <Text
                style={[
                  styles.pill,
                  item.state === 'synced'
                    ? { backgroundColor: colors.forest50, color: colors.forest800 }
                    : item.state === 'waiting'
                      ? { backgroundColor: colors.warnSoft, color: colors.warn }
                      : { backgroundColor: colors.dangerSoft, color: colors.danger },
                ]}
              >
                {item.state === 'synced' ? 'Synced' : item.state === 'waiting' ? 'Waiting' : 'Not accepted'}
              </Text>
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}
