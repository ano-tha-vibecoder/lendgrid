import '../src/lib/polyfills';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { colors } from '../src/ui';

export default function RootLayout() {
  return (
    <>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.forest900 },
          headerTintColor: '#fff',
          headerTitleStyle: { fontWeight: '700' },
          contentStyle: { backgroundColor: colors.canvas },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Borrowers' }} />
        <Stack.Screen name="login" options={{ title: 'LendGrid Field', headerBackVisible: false }} />
        <Stack.Screen name="borrower/new" options={{ title: 'New borrower' }} />
        <Stack.Screen name="borrower/[id]" options={{ title: 'Borrower' }} />
        <Stack.Screen name="application/new" options={{ title: 'New application' }} />
      </Stack>
    </>
  );
}
