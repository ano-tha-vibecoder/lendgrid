'use client';

import { useEffect, useState } from 'react';
import type { DeviceDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';

type Action = { id: string; kind: 'wipe' | 'revoke' } | null;

export default function DevicesPage() {
  const { call, can } = useSession();
  const [devices, setDevices] = useState<DeviceDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Action>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!can('device.manage')) return;
    call<{ data: DeviceDto[] }>('/devices')
      .then((r) => setDevices(r.data))
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load devices'));
  }, [call, can]);

  if (!can('device.manage')) return <Alert tone="warn" title="You don't have permission to manage field devices." />;

  const act = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      const updated = await call<DeviceDto>(`/devices/${confirm.id}/${confirm.kind}`, { method: 'POST' });
      setDevices((list) => list?.map((d) => (d.id === updated.id ? updated : d)) ?? null);
      setConfirm(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  const status = (d: DeviceDto) => (d.revoked_at ? 'Revoked' : d.wipe_requested ? 'Wipe pending' : 'Active');
  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Field devices</h1>
      <p className="mt-1 text-sm text-muted">Phones signed in to LendGrid Field. Wipe a lost phone: its local data is erased the next time it connects.</p>
      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {confirm ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gold-400/50 bg-warn-soft px-4 py-3 text-sm text-warn">
            <span>
              {confirm.kind === 'wipe'
                ? 'The phone will erase all LendGrid data and sign out when it next syncs. Changes it has not synced yet are lost.'
                : 'The phone is cut off immediately. It cannot sync again, and any unsynced changes on it never arrive.'}
            </span>
            <span className="flex gap-2">
              <button type="button" onClick={() => setConfirm(null)} className="h-9 rounded-lg border border-line-strong px-3 font-semibold text-ink hover:bg-canvas">Cancel</button>
              <button type="button" disabled={busy} onClick={act} className="h-9 rounded-lg bg-danger px-3 font-semibold text-white disabled:opacity-60">
                {confirm.kind === 'wipe' ? 'Yes, wipe' : 'Yes, revoke'}
              </button>
            </span>
          </div>
        ) : null}
      </div>
      {!devices ? (
        <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
      ) : devices.length === 0 ? (
        <p className="mt-6 rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No field devices yet.</p>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-2xl border border-line bg-surface">
          <table className="w-full min-w-[680px] text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-4 py-3 font-semibold">Officer</th>
                <th className="px-4 py-3 font-semibold">Phone</th>
                <th className="px-4 py-3 font-semibold">Last sync</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {devices.map((d) => (
                <tr key={d.id}>
                  <td className="px-4 py-3 font-semibold">{d.user.name}</td>
                  <td className="px-4 py-3">
                    {d.name ?? d.platform ?? 'Unknown'}
                    <div className="text-xs text-muted">App {d.app_version ?? '?'} · since {formatDate(d.created_at)}</div>
                  </td>
                  <td className="px-4 py-3">{d.last_sync_at ? formatDate(d.last_sync_at) : 'Never'}</td>
                  <td className="px-4 py-3">{status(d)}</td>
                  <td className="px-4 py-3 text-right">
                    {!d.revoked_at ? (
                      <span className="inline-flex gap-2">
                        {!d.wipe_requested ? (
                          <button type="button" onClick={() => setConfirm({ id: d.id, kind: 'wipe' })} className="rounded-lg px-2 py-1 text-xs font-semibold text-warn hover:bg-warn-soft">Wipe</button>
                        ) : null}
                        <button type="button" onClick={() => setConfirm({ id: d.id, kind: 'revoke' })} className="rounded-lg px-2 py-1 text-xs font-semibold text-danger hover:bg-danger-soft">Revoke</button>
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
