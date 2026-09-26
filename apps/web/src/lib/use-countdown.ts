'use client';

import { useEffect, useState } from 'react';

/** Seconds remaining until `until` (epoch ms), ticking once a second. 0 when unset or passed. */
export function useCountdown(until: number | null): number {
  const remaining = () => (until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0);
  const [seconds, setSeconds] = useState(remaining);

  useEffect(() => {
    setSeconds(remaining());
    if (!until) return;
    const id = setInterval(() => {
      const left = remaining();
      setSeconds(left);
      if (left === 0) clearInterval(id);
    }, 250);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [until]);

  return seconds;
}

export function formatClock(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
