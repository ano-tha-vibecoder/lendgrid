import { useCallback, useState } from 'react';
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import type { CaseSummaryDto } from '@lendgrid/schemas';
import { appSync, syncNow } from '../../src/lib/sync';
import { Banner, colors, styles } from '../../src/ui';

const money = (d: string, c: string) => `${c === 'USD' ? 'US$' : 'ZiG '}${d}`;

/** The officer's open collection cases from the last sync, highest priority first. Works offline. */
export default function WorklistScreen() {
  const [cases, setCases] = useState<CaseSummaryDto[]>([]);
  const [syncing, setSyncing] = useState(false);
  const load = useCallback(() => void appSync().then(({ store }) => store.worklist()).then(setCases), []);
  useFocusEffect(load);

  const sync = async () => {
    setSyncing(true);
    try {
      await syncNow();
      load();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <View style={styles.screen}>
      <FlatList
        contentContainerStyle={styles.content}
        data={cases}
        keyExtractor={(c) => c.id}
        refreshControl={<RefreshControl refreshing={syncing} onRefresh={sync} />}
        ListHeaderComponent={<View style={{ marginBottom: 10 }}><Banner tone="info">Visits and promises you record here sync when you have signal. Payments are never taken on this phone.</Banner></View>}
        ListEmptyComponent={<Text style={[styles.muted, { textAlign: 'center', marginTop: 40 }]}>No cases assigned to you. Pull down to sync.</Text>}
        renderItem={({ item }) => (
          <Pressable onPress={() => router.push(`/collections/${item.id}`)} style={({ pressed }) => [styles.card, { marginBottom: 8, opacity: pressed ? 0.8 : 1 }]}>
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: '700', fontSize: 16, color: colors.ink }}>{item.borrower.name}</Text>
                <Text style={styles.muted}>{item.loan.loan_number} · {item.days_past_due} days late{item.open_promise ? ` · promised ${money(item.open_promise.amount, item.loan.currency)} by ${item.open_promise.promised_on}` : ''}</Text>
              </View>
              <Text style={[styles.pill, item.days_past_due > 30 ? { backgroundColor: colors.dangerSoft, color: colors.danger } : { backgroundColor: colors.warnSoft, color: colors.warn }]}>
                {money(item.overdue, item.loan.currency)}
              </Text>
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}
