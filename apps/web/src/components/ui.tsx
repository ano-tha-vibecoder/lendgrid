'use client';

import { forwardRef, useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react';
import { ArrowRight, Danger, InfoCircle, TimeCircle } from 'react-iconly';

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <svg className={`size-5 animate-spin ${className}`} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  icon: ReactNode;
  hint?: ReactNode;
  error?: string | undefined;
  /** Rendered inside the input on the right (e.g. show/hide password). */
  trailing?: ReactNode;
  /** Rendered under the input, above the error (e.g. caps-lock warning). */
  below?: ReactNode;
}

/** Labelled input with a leading Iconly icon, inline validation and accessible error wiring. */
export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field(
  { label, icon, hint, error, trailing, below, className = '', ...input },
  ref,
) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className={className}>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-semibold text-ink">
          {label}
        </label>
        {hint ? (
          <span id={`${id}-hint`} className="text-xs text-muted">
            {hint}
          </span>
        ) : null}
      </div>
      <div
        className={`group relative flex items-center rounded-xl border bg-surface transition-[border-color,box-shadow] duration-150
          ${error ? 'border-danger/70 shadow-[0_0_0_4px_rgba(180,35,24,0.08)]' : 'border-line-strong hover:border-ink-soft/40 focus-within:border-forest-600 focus-within:shadow-[0_0_0_4px_rgba(29,115,85,0.14)]'}`}
      >
        <span
          className={`iconly pointer-events-none absolute left-3.5 transition-colors ${error ? 'text-danger' : 'text-muted group-focus-within:text-forest-700'}`}
        >
          {icon}
        </span>
        <input
          ref={ref}
          id={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className="h-12 w-full rounded-xl bg-transparent pl-11 pr-3 text-[15px] text-ink outline-none placeholder:text-muted/70"
          {...input}
        />
        {trailing ? <span className="pr-1.5">{trailing}</span> : null}
      </div>
      {below}
      {error ? (
        <p id={`${id}-error`} className="mt-1.5 animate-rise text-[13px] font-medium text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
});

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  loading?: boolean;
  arrow?: boolean;
}

export function PrimaryButton({ loading, arrow, children, disabled, className = '', ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`group relative inline-flex h-12 w-full items-center justify-center gap-2 overflow-hidden rounded-xl bg-forest-800 px-5 text-[15px] font-semibold text-white
        shadow-[0_1px_0_rgba(255,255,255,0.12)_inset,0_8px_20px_-8px_rgba(11,51,39,0.6)] transition
        hover:bg-forest-700 active:translate-y-px focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-forest-600/30
        disabled:cursor-not-allowed disabled:bg-forest-800/55 disabled:shadow-none ${className}`}
    >
      {loading ? <Spinner /> : null}
      <span>{children}</span>
      {arrow && !loading ? (
        <span className="iconly transition-transform duration-200 group-hover:translate-x-1 group-disabled:translate-x-0">
          <ArrowRight size="small" />
        </span>
      ) : null}
    </button>
  );
}

export function GhostButton({ children, className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-semibold text-forest-700 transition hover:bg-forest-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-forest-600/25 ${className}`}
    >
      {children}
    </button>
  );
}

type AlertTone = 'danger' | 'warn' | 'info';

const toneStyles: Record<AlertTone, string> = {
  danger: 'border-danger/25 bg-danger-soft text-danger',
  warn: 'border-gold-400/50 bg-warn-soft text-warn',
  info: 'border-forest-100 bg-forest-50 text-forest-800',
};

export function Alert({ tone, title, children, shakeKey }: { tone: AlertTone; title: string; children?: ReactNode; shakeKey?: number }) {
  const Icon = tone === 'danger' ? Danger : tone === 'warn' ? TimeCircle : InfoCircle;
  return (
    <div
      key={shakeKey}
      role={tone === 'info' ? 'status' : 'alert'}
      className={`flex gap-3 rounded-xl border px-3.5 py-3 text-sm ${toneStyles[tone]} ${tone === 'danger' ? 'animate-shake' : 'animate-rise'}`}
    >
      <span className="iconly mt-px shrink-0">
        <Icon size="small" set="bold" />
      </span>
      <div>
        <p className="font-semibold">{title}</p>
        {children ? <div className="mt-0.5 opacity-90">{children}</div> : null}
      </div>
    </div>
  );
}
