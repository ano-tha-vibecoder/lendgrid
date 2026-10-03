import './polyfills';
import Constants from 'expo-constants';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { uuidv7 } from 'uuidv7';
import type { DeviceDto } from '@lendgrid/schemas';
import { fetchTransport, SyncEngine, type SyncReport } from '@lendgrid/sync-client';
import { accessToken, API_URL, signOutLocal } from './auth';
import { openLocalDb, SqliteSyncStore } from './db';

const DEVICE_KEY = 'lg.device-id';

export interface AppSync {
  store: SqliteSyncStore;
  engine: SyncEngine;
  deviceId: string;
}

let instance: Promise<AppSync> | null = null;
const listeners = new Set<(r: SyncReport | null) => void>();
let lastReport: SyncReport | null = null;

/** The device's id: generated once per install, kept in the keystore. */
async function deviceId(): Promise<string> {
  let id = await SecureStore.getItemAsync(DEVICE_KEY);
  if (!id) {
    id = uuidv7();
    await SecureStore.setItemAsync(DEVICE_KEY, id);
  }
  return id;
}

export function appSync(): Promise<AppSync> {
  instance ??= (async () => {
    const store = new SqliteSyncStore(await openLocalDb());
    const id = await deviceId();
    const engine = new SyncEngine(store, fetchTransport({ baseUrl: API_URL, token: accessToken }), { deviceId: id, newId: uuidv7 });
    // Sync whenever the phone gets signal back.
    Network.addNetworkStateListener((s) => {
      if (s.isInternetReachable) void syncNow();
    });
    return { store, engine, deviceId: id };
  })();
  return instance;
}

/** Binds this install to the signed-in user (POST /devices/register). */
export async function registerDevice(): Promise<DeviceDto> {
  const { deviceId: id } = await appSync();
  const token = await accessToken();
  const res = await fetch(`${API_URL}/v1/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Client': 'field' },
    body: JSON.stringify({
      device_id: id, platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'web' ? 'web' : 'android',
      app_version: Constants.expoConfig?.version ?? '0.0.0', name: null,
    }),
  });
  const data = (await res.json()) as DeviceDto & { title?: string; detail?: string };
  if (!res.ok) throw new Error(data.detail ?? data.title ?? 'Could not register this phone');
  return data;
}

export async function syncNow(): Promise<SyncReport> {
  const { engine } = await appSync();
  const report = await engine.syncOnce();
  if (report.wiped) await signOutLocal();
  lastReport = report;
  for (const l of listeners) l(report);
  return report;
}

export function onSync(listener: (r: SyncReport | null) => void): () => void {
  listeners.add(listener);
  listener(lastReport);
  return () => listeners.delete(listener);
}
