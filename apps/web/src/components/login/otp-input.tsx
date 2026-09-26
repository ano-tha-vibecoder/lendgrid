'use client';

import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from 'react';

interface OtpInputProps {
  value: string;
  onChange(value: string): void;
  /** Fired once when the sixth digit is entered. */
  onComplete(value: string): void;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
}

const LENGTH = 6;

/**
 * Six single-digit boxes that behave like one field: typing advances, Backspace steps back,
 * arrow keys move, and pasting "123 456" or an SMS autofill fills every box at once.
 */
export function OtpInput({ value, onChange, onComplete, disabled, invalid, autoFocus }: OtpInputProps) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length: LENGTH }, (_, i) => value[i] ?? '');

  useEffect(() => {
    if (autoFocus) refs.current[0]?.focus();
  }, [autoFocus]);

  useEffect(() => {
    if (invalid) refs.current[Math.min(value.length, LENGTH - 1)]?.focus();
  }, [invalid, value.length]);

  const focusAt = (i: number) => refs.current[Math.max(0, Math.min(LENGTH - 1, i))]?.focus();

  const commit = (next: string) => {
    const clean = next.replace(/\D/g, '').slice(0, LENGTH);
    onChange(clean);
    if (clean.length === LENGTH) onComplete(clean);
    return clean;
  };

  const handleInput = (i: number, raw: string) => {
    const typed = raw.replace(/\D/g, '');
    if (!typed) return;
    // Autofill can drop the whole code into one box.
    if (typed.length > 1) {
      const filled = commit(value.slice(0, i) + typed);
      focusAt(filled.length);
      return;
    }
    const next = (value.slice(0, i) + typed + value.slice(i + 1)).slice(0, LENGTH);
    commit(next);
    focusAt(i + 1);
  };

  const handleKey = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (digits[i]) commit(value.slice(0, i) + value.slice(i + 1));
      else if (i > 0) {
        commit(value.slice(0, i - 1) + value.slice(i));
        focusAt(i - 1);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusAt(i - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusAt(i + 1);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '');
    if (!pasted) return;
    e.preventDefault();
    focusAt(commit(pasted).length);
  };

  return (
    <div className={`flex justify-between gap-2 sm:gap-2.5 ${invalid ? 'animate-shake' : ''}`} role="group" aria-label="6-digit code">
      {digits.map((d, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          value={d}
          disabled={disabled}
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          maxLength={LENGTH}
          aria-label={`Digit ${i + 1}`}
          aria-invalid={invalid || undefined}
          onChange={(e) => handleInput(i, e.target.value)}
          onKeyDown={(e) => handleKey(i, e)}
          onPaste={handlePaste}
          onFocus={(e) => e.target.select()}
          className={`h-14 w-full min-w-0 rounded-xl border bg-surface text-center font-mono text-2xl font-semibold text-ink caret-forest-600 outline-none transition
            ${i === 2 ? 'mr-2 sm:mr-3' : ''}
            ${invalid ? 'border-danger/70 bg-danger-soft/40' : d ? 'border-forest-600 bg-forest-50/60' : 'border-line-strong'}
            focus:border-forest-600 focus:shadow-[0_0_0_4px_rgba(29,115,85,0.14)] disabled:opacity-60`}
        />
      ))}
    </div>
  );
}
