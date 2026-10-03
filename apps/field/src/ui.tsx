import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';

/** Brand tokens shared with the web back office (apps/web/src/app/globals.css). */
export const colors = {
  forest900: '#0b3327',
  forest800: '#114434',
  forest700: '#175a44',
  forest50: '#eef7f2',
  gold: '#efc15a',
  canvas: '#f6f5f1',
  surface: '#ffffff',
  ink: '#121a17',
  muted: '#6b7671',
  line: '#e3e1da',
  danger: '#b42318',
  dangerSoft: '#fdecea',
  warn: '#8a5a00',
  warnSoft: '#fff5dc',
};

export function Button({ title, onPress, busy, kind = 'primary', disabled }: { title: string; onPress(): void; busy?: boolean; kind?: 'primary' | 'secondary'; disabled?: boolean }) {
  const primary = kind === 'primary';
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [styles.button, primary ? styles.primary : styles.secondary, (pressed || disabled) && { opacity: 0.7 }]}
    >
      {busy ? <ActivityIndicator color={primary ? '#fff' : colors.forest800} /> : <Text style={[styles.buttonText, !primary && { color: colors.forest800 }]}>{title}</Text>}
    </Pressable>
  );
}

export function Field({ label, error, ...input }: TextInputProps & { label: string; error?: string | undefined }) {
  return (
    <View style={{ marginBottom: 14 }}>
      <Text style={styles.label}>{label}</Text>
      <TextInput placeholderTextColor={colors.muted} style={[styles.input, error ? { borderColor: colors.danger } : null]} {...input} />
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

export function Card({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <View style={styles.card}>
      {title ? <Text style={styles.cardTitle}>{title}</Text> : null}
      {children}
    </View>
  );
}

export function Banner({ tone, children }: { tone: 'info' | 'warn' | 'danger'; children: ReactNode }) {
  const bg = tone === 'danger' ? colors.dangerSoft : tone === 'warn' ? colors.warnSoft : colors.forest50;
  const fg = tone === 'danger' ? colors.danger : tone === 'warn' ? colors.warn : colors.forest800;
  return (
    <View style={[styles.banner, { backgroundColor: bg }]}>
      <Text style={{ color: fg, fontWeight: '600' }}>{children}</Text>
    </View>
  );
}

export const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.canvas },
  content: { padding: 16, paddingBottom: 40 },
  h1: { fontSize: 24, fontWeight: '700', color: colors.ink },
  muted: { color: colors.muted },
  label: { fontWeight: '600', color: colors.ink, marginBottom: 6 },
  input: { borderWidth: 1, borderColor: colors.line, borderRadius: 12, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 16, color: colors.ink },
  error: { color: colors.danger, marginTop: 4, fontSize: 13 },
  button: { height: 50, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18 },
  primary: { backgroundColor: colors.forest800 },
  secondary: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.line },
  buttonText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  card: { backgroundColor: colors.surface, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 16, marginBottom: 14 },
  cardTitle: { fontWeight: '700', fontSize: 16, marginBottom: 10, color: colors.ink },
  banner: { borderRadius: 12, padding: 12, marginBottom: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  pill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3, fontSize: 12, fontWeight: '700', overflow: 'hidden' },
});
