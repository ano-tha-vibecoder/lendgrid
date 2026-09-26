'use client';

import { useRef, type PointerEvent } from 'react';
import { Graph, ShieldDone, Wallet } from 'react-iconly';
import { Logo } from '../logo';

const FEATURES = [
  {
    Icon: ShieldDone,
    title: 'Decisions you can defend',
    body: 'Score thin-file traders and farmers with the reasons behind every recommendation.',
  },
  {
    Icon: Wallet,
    title: 'USD and ZiG, side by side',
    body: 'Disburse and collect on EcoCash and Paynow, with a ledger that never mixes currencies.',
  },
  {
    Icon: Graph,
    title: 'Month-end in one click',
    body: 'PAR, collections and RBZ return extracts straight from the loan book.',
  },
];

/** Left-hand panel on wide screens. The grid texture brightens around the pointer. */
export function BrandPanel() {
  const ref = useRef<HTMLDivElement>(null);

  const track = (e: PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    el.style.setProperty('--my', `${e.clientY - rect.top}px`);
  };

  return (
    <div
      ref={ref}
      onPointerMove={track}
      className="relative hidden overflow-hidden bg-forest-950 text-white lg:flex lg:w-[46%] lg:flex-col xl:w-1/2"
      style={{ ['--mx' as string]: '30%', ['--my' as string]: '40%' }}
    >
      {/* Base grid, then a brighter copy of the grid revealed only near the pointer. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 opacity-[0.07]"
        style={{
          backgroundImage:
            'linear-gradient(to right, #fff 1px, transparent 1px), linear-gradient(to bottom, #fff 1px, transparent 1px)',
          backgroundSize: '44px 44px',
        }}
      />
      <div
        aria-hidden="true"
        className="absolute inset-0 transition-opacity duration-300"
        style={{
          backgroundImage:
            'linear-gradient(to right, rgba(245,214,143,0.55) 1px, transparent 1px), linear-gradient(to bottom, rgba(245,214,143,0.55) 1px, transparent 1px)',
          backgroundSize: '44px 44px',
          maskImage: 'radial-gradient(220px circle at var(--mx) var(--my), #000 0%, transparent 70%)',
          WebkitMaskImage: 'radial-gradient(220px circle at var(--mx) var(--my), #000 0%, transparent 70%)',
        }}
      />
      <div
        aria-hidden="true"
        className="absolute -right-40 -top-40 size-[520px] rounded-full bg-forest-600/25 blur-3xl"
      />
      <div aria-hidden="true" className="absolute -bottom-48 -left-24 size-[420px] rounded-full bg-gold-400/10 blur-3xl" />

      <div className="relative flex flex-1 flex-col justify-between p-12 xl:p-16">
        <Logo tone="light" />

        <div className="max-w-md">
          <p className="mb-4 inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs font-medium tracking-wide text-gold-300">
            <span className="size-1.5 rounded-full bg-gold-400" />
            Built for Zimbabwean microlenders
          </p>
          <h1 className="text-[2.6rem] font-bold leading-[1.08] tracking-tight xl:text-5xl">
            Say yes to the market trader. <span className="text-gold-300">Responsibly.</span>
          </h1>
          <ul className="mt-10 space-y-6">
            {FEATURES.map(({ Icon, title, body }) => (
              <li key={title} className="flex gap-4">
                <span className="iconly grid size-11 shrink-0 place-items-center rounded-xl border border-white/10 bg-white/[0.06] text-gold-300">
                  <Icon set="two-tone" primaryColor="#f5d68f" secondaryColor="#23906a" />
                </span>
                <span>
                  <span className="block font-semibold">{title}</span>
                  <span className="mt-0.5 block text-sm leading-relaxed text-white/65">{body}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs text-white/45">Origination · Scoring · Servicing · Collections · Reporting</p>
      </div>
    </div>
  );
}
