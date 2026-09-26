import { defineConfig } from 'vitest/config';

// Property-based tests run hundreds of cases; the 5s default is too tight when packages test in parallel.
export default defineConfig({ test: { testTimeout: 60_000 } });
