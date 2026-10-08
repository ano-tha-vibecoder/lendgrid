'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ParPointDto } from '@lendgrid/schemas';
import { formatDate, formatMoney } from '@/lib/format';

/**
 * Chart colours: categorical slots 1-3 of the validated reference palette (blue, orange, aqua; all-pairs CVD ΔE ≥ 9.2,
 * normal-vision ΔE ≥ 24 on the light surface). Aqua is under 3:1 contrast, so every line carries a direct label and
 * each chart has a table view. Due amounts are a neutral reference, not a series colour. Text never uses series colours.
 */
const SERIES = ['#2a78d6', '#eb6834', '#1baf7a'] as const;
const NEUTRAL = '#b9b7ae';
const GRID = '#e7e5df';
const pct = (b: number) => `${(b / 100).toFixed(1)}%`;

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.round(e!.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** A round axis maximum above the data. */
function niceMax(v: number): number {
  if (v <= 0) return 100;
  const step = 10 ** Math.floor(Math.log10(v));
  return Math.ceil((v * 1.1) / step) * step;
}

export function ChartFrame({ title, subtitle, legend, table, children }: { title: string; subtitle?: string; legend?: ReactNode; table: ReactNode; children: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">{title}</h2>
          {subtitle ? <p className="text-xs text-muted">{subtitle}</p> : null}
        </div>
        <button type="button" onClick={() => setAsTable(!asTable)} className="text-xs font-semibold text-forest-700 hover:underline">{asTable ? 'Show chart' : 'Show as table'}</button>
      </div>
      {legend && !asTable ? <div className="mt-3 flex flex-wrap gap-4 text-xs text-ink-soft">{legend}</div> : null}
      <div className="mt-3">{asTable ? <div className="max-h-72 overflow-auto">{table}</div> : children}</div>
    </section>
  );
}

const Key = ({ color, label, line }: { color: string; label: string; line?: boolean }) => (
  <span className="inline-flex items-center gap-1.5">
    <span aria-hidden className={line ? 'h-0.5 w-4 rounded-full' : 'size-2.5 rounded-sm'} style={{ backgroundColor: color }} />
    {label}
  </span>
);

/** PAR1/PAR30/PAR90 over time: one % axis, 2px lines, end labels, crosshair tooltip. */
export function ParChart({ points }: { points: ParPointDto[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 220;
  const pad = { l: 48, r: 96, t: 10, b: 26 };
  const keys = ['par1_bps', 'par30_bps', 'par90_bps'] as const;
  const labels = ['PAR1', 'PAR30', 'PAR90'];
  // A share of the book: never past 100%.
  const max = Math.min(10_000, niceMax(Math.max(0, ...points.map((p) => p.par1_bps))));
  const iw = Math.max(0, width - pad.l - pad.r);
  const ih = H - pad.t - pad.b;
  const x = (i: number) => pad.l + (points.length <= 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v: number) => pad.t + ih - (v / max) * ih;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));
  // Four dates where there is room for them; first and last only on narrow (phone) charts.
  const xTicks = !points.length ? [] : iw < 360 ? [...new Set([0, points.length - 1])]
    : [...new Set([0, Math.round((points.length - 1) / 3), Math.round(((points.length - 1) * 2) / 3), points.length - 1])];
  // End labels, nudged apart so they never collide.
  const ends = useMemo(() => {
    if (!points.length) return [];
    const last = points.at(-1)!;
    const ys = keys.map((k, i) => ({ i, y: y(last[k]) })).sort((a, b) => a.y - b.y);
    for (let j = 1; j < ys.length; j++) if (ys[j]!.y - ys[j - 1]!.y < 13) ys[j]!.y = ys[j - 1]!.y + 13;
    return ys;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, width, max]);

  const table = (
    <table className="w-full text-left text-xs tabular-nums">
      <thead className="text-muted"><tr><th className="py-1 font-semibold">Date</th><th className="text-right font-semibold">Book</th>{labels.map((l) => <th key={l} className="text-right font-semibold">{l}</th>)}</tr></thead>
      <tbody className="divide-y divide-line">{[...points].reverse().map((p) => (
        <tr key={p.as_of}><td className="py-1">{formatDate(p.as_of)}</td><td className="text-right">{p.outstanding_principal}</td>{keys.map((k) => <td key={k} className="text-right">{pct(p[k])}</td>)}</tr>
      ))}</tbody>
    </table>
  );

  return (
    <ChartFrame title="Portfolio at risk" subtitle="Share of principal still owed on loans more than 1, 30 and 90 days late" table={table}
      legend={labels.map((l, i) => <Key key={l} color={SERIES[i]!} label={l} line />)}>
      <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
        {width > 0 && points.length ? (
          <svg width={width} height={H} role="img" aria-label={`PAR trend: PAR30 ${pct(points.at(-1)!.par30_bps)} on ${formatDate(points.at(-1)!.as_of)}`}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={pad.l} x2={pad.l + iw} y1={y(t)} y2={y(t)} stroke={GRID} strokeWidth={1} />
                <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted text-[11px] tabular-nums">{`${Math.round(t / 100)}%`}</text>
              </g>
            ))}
            {xTicks.map((i) => <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'} className="fill-muted text-[11px]">{formatDate(points[i]!.as_of)}</text>)}
            {keys.map((k, s) => (
              <path key={k} d={points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join('')} fill="none" stroke={SERIES[s]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {ends.map(({ i, y: ly }) => (
              <g key={i}>
                <circle cx={x(points.length - 1)} cy={y(points.at(-1)![keys[i]!])} r={4} fill={SERIES[i]} stroke="#fff" strokeWidth={2} />
                <text x={x(points.length - 1) + 10} y={ly} dy="0.32em" className="fill-ink text-[11px] font-semibold">{labels[i]} {pct(points.at(-1)![keys[i]!])}</text>
              </g>
            ))}
            {hover !== null ? (
              <g>
                <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + ih} stroke="#8d8b83" strokeWidth={1} strokeDasharray="3 3" />
                {keys.map((k, s) => <circle key={k} cx={x(hover)} cy={y(points[hover]![k])} r={4} fill={SERIES[s]} stroke="#fff" strokeWidth={2} />)}
              </g>
            ) : null}
            <rect x={pad.l} y={pad.t} width={iw} height={ih} fill="transparent"
              onMouseMove={(e) => {
                const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                const i = Math.round(((e.clientX - box.left - pad.l) / Math.max(1, iw)) * (points.length - 1));
                setHover(Math.min(points.length - 1, Math.max(0, i)));
              }} />
          </svg>
        ) : <div style={{ height: H }} className="grid place-items-center text-sm text-muted">{points.length ? '' : 'No daily runs yet.'}</div>}
        {hover !== null && points[hover] ? (
          <div className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md"
            style={{ left: Math.min(Math.max(0, x(hover) + 12), Math.max(0, width - 170)) }}>
            <div className="font-semibold text-ink">{formatDate(points[hover]!.as_of)}</div>
            {keys.map((k, s) => <div key={k} className="mt-0.5 flex items-center justify-between gap-4 tabular-nums text-ink-soft"><Key color={SERIES[s]!} label={labels[s]!} line /><span className="font-semibold text-ink">{pct(points[hover]![k])}</span></div>)}
            <div className="mt-1 text-muted">Book {points[hover]!.outstanding_principal}</div>
          </div>
        ) : null}
      </div>
    </ChartFrame>
  );
}

/** Collected against due, per week: paired bars on one money axis; due is the neutral reference. */
export function CollectionsChart({ points, currency }: { points: ParPointDto[]; currency: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const weeks = useMemo(() => {
    const out: { start: string; due: number; collected: number }[] = [];
    for (const p of points) {
      const d = new Date(`${p.as_of}T00:00:00Z`);
      const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
      const w = out.at(-1)?.start === monday ? out.at(-1)! : (out.push({ start: monday, due: 0, collected: 0 }), out.at(-1)!);
      w.due += Math.round(Number(p.due) * 100);
      w.collected += Math.round(Number(p.collected) * 100);
    }
    return out.slice(-12);
  }, [points]);
  const H = 200;
  const pad = { l: 56, r: 8, t: 10, b: 26 };
  const iw = Math.max(0, width - pad.l - pad.r);
  const ih = H - pad.t - pad.b;
  const max = niceMax(Math.max(0, ...weeks.flatMap((w) => [w.due, w.collected])) / 100) * 100;
  const y = (c: number) => pad.t + ih - (c / max) * ih;
  const band = weeks.length ? iw / weeks.length : 0;
  const bar = Math.max(3, Math.min(18, (band - 10) / 2));
  const money = (c: number) => formatMoney((c / 100).toFixed(2), currency);
  const short = (c: number) => (c >= 100_000 ? `${(c / 100_000).toFixed(1)}k` : `${Math.round(c / 100)}`);
  const top = (x0: number, w: number, y0: number, h: number) =>
    h <= 0 ? '' : `M${x0},${y0 + h}V${y0 + Math.min(4, h)}Q${x0},${y0} ${x0 + Math.min(4, w / 2)},${y0}H${x0 + w - Math.min(4, w / 2)}Q${x0 + w},${y0} ${x0 + w},${y0 + Math.min(4, h)}V${y0 + h}Z`;

  const table = (
    <table className="w-full text-left text-xs tabular-nums">
      <thead className="text-muted"><tr><th className="py-1 font-semibold">Week of</th><th className="text-right font-semibold">Due</th><th className="text-right font-semibold">Collected</th><th className="text-right font-semibold">Rate</th></tr></thead>
      <tbody className="divide-y divide-line">{[...weeks].reverse().map((w) => (
        <tr key={w.start}><td className="py-1">{formatDate(w.start)}</td><td className="text-right">{money(w.due)}</td><td className="text-right">{money(w.collected)}</td><td className="text-right">{w.due ? `${Math.round((w.collected / w.due) * 100)}%` : '–'}</td></tr>
      ))}</tbody>
    </table>
  );

  return (
    <ChartFrame title="Collected against due" subtitle="Per week; collected includes prepayments and arrears paid" table={table}
      legend={<><Key color={NEUTRAL} label="Due" /><Key color={SERIES[0]} label="Collected" /></>}>
      <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
        {width > 0 && weeks.length ? (
          <svg width={width} height={H} role="img" aria-label="Weekly amounts due and collected">
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line x1={pad.l} x2={pad.l + iw} y1={y(max * f)} y2={y(max * f)} stroke={GRID} strokeWidth={1} />
                <text x={pad.l - 8} y={y(max * f)} dy="0.32em" textAnchor="end" className="fill-muted text-[11px] tabular-nums">{short(max * f)}</text>
              </g>
            ))}
            {weeks.map((w, i) => {
              const cx = pad.l + band * i + band / 2;
              return (
                <g key={w.start} onMouseEnter={() => setHover(i)}>
                  <rect x={pad.l + band * i} y={pad.t} width={band} height={ih} fill={hover === i ? '#f3f2ee' : 'transparent'} />
                  <path d={top(cx - bar - 1, bar, y(w.due), pad.t + ih - y(w.due))} fill={NEUTRAL} />
                  <path d={top(cx + 1, bar, y(w.collected), pad.t + ih - y(w.collected))} fill={SERIES[0]} />
                  {i % Math.ceil(weeks.length / 6) === 0 ? <text x={cx} y={H - 6} textAnchor="middle" className="fill-muted text-[11px]">{formatDate(w.start).replace(/ \d{4}$/, '')}</text> : null}
                </g>
              );
            })}
          </svg>
        ) : <div style={{ height: H }} className="grid place-items-center text-sm text-muted">{weeks.length ? '' : 'No daily runs yet.'}</div>}
        {hover !== null && weeks[hover] ? (
          <div className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md"
            style={{ left: Math.min(Math.max(0, pad.l + band * hover + band), Math.max(0, width - 170)) }}>
            <div className="font-semibold text-ink">Week of {formatDate(weeks[hover]!.start)}</div>
            <div className="mt-0.5 flex justify-between gap-4 tabular-nums"><Key color={NEUTRAL} label="Due" /><span className="font-semibold text-ink">{money(weeks[hover]!.due)}</span></div>
            <div className="flex justify-between gap-4 tabular-nums"><Key color={SERIES[0]} label="Collected" /><span className="font-semibold text-ink">{money(weeks[hover]!.collected)}</span></div>
          </div>
        ) : null}
      </div>
    </ChartFrame>
  );
}
