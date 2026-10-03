import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text } from 'react-native';
import { router } from 'expo-router';
import { AuthError, lastOrganisation, login } from '../src/lib/auth';
import { registerDevice, syncNow } from '../src/lib/sync';
import { Banner, Button, Field, styles } from '../src/ui';

export default function LoginScreen() {
  const [organisation, setOrganisation] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void lastOrganisation().then(setOrganisation);
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await login(organisation.trim().toLowerCase(), email.trim().toLowerCase(), password);
      await registerDevice();
      void syncNow(); // first pull: products and assigned borrowers
      router.replace('/');
    } catch (err) {
      setError(err instanceof AuthError ? err.message : 'Cannot reach LendGrid. You need a connection to sign in the first time.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={[styles.h1, { marginBottom: 4 }]}>Sign in</Text>
        <Text style={[styles.muted, { marginBottom: 20 }]}>Once signed in, you can capture borrowers without signal. They sync when you are back online.</Text>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <Field label="Organisation code" value={organisation} onChangeText={setOrganisation} autoCapitalize="none" autoCorrect={false} />
        <Field label="Work email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
        <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" />
        <Button title="Sign in" onPress={submit} busy={busy} disabled={!organisation || !email || !password} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
