'use client';

import type { ReactNode } from 'react';

/** Form building blocks shared by the back-office forms (products, borrowers). */
export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Grid({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-4 ${className}`}>{children}</div>;
}

const inputClass = (error?: string) =>
  `h-11 w-full rounded-xl border bg-surface px-3 text-[15px] outline-none transition focus:border-forest-600 focus:shadow-[0_0_0_4px_rgba(29,115,85,0.14)] disabled:bg-canvas disabled:text-muted ${error ? 'border-danger/70' : 'border-line-strong'}`;

export function TextField(props: { label: string; value: string; onChange(v: string): void; error?: string | undefined; hint?: string; disabled?: boolean; wide?: boolean; inputMode?: 'decimal' | 'numeric'; type?: string; placeholder?: string }) {
  return (
    <label className={`block ${props.wide ? 'sm:col-span-2 lg:col-span-1' : ''}`}>
      <span className="mb-1.5 flex justify-between gap-2 text-sm font-semibold">
        {props.label}
        {props.hint ? <span className="text-xs font-normal text-muted">{props.hint}</span> : null}
      </span>
      <input
        className={inputClass(props.error)}
        value={props.value}
        disabled={props.disabled}
        inputMode={props.inputMode}
        type={props.type ?? 'text'}
        placeholder={props.placeholder}
        aria-invalid={props.error ? true : undefined}
        onChange={(e) => props.onChange(e.target.value)}
      />
      <FieldError message={props.error} />
    </label>
  );
}

export function SelectField<T extends string>(props: { label: string; value: T; onChange(v: T): void; options: Record<T, string> }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-semibold">{props.label}</span>
      <select className={inputClass()} value={props.value} onChange={(e) => props.onChange(e.target.value as T)}>
        {(Object.entries(props.options) as [T, string][]).map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ReadOnly({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span className="mb-1.5 block text-sm font-semibold">{label}</span>
      <div className="flex h-11 items-center rounded-xl border border-line bg-canvas px-3 text-[15px] text-ink-soft">{value}</div>
    </div>
  );
}

export function FieldError({ message }: { message?: string | undefined }) {
  return message ? (
    <p className="mt-1.5 text-[13px] font-medium text-danger" role="alert">
      {message}
    </p>
  ) : null;
}
