import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // better-sqlite3 is a native addon; process forks are the most robust pool for it.
    pool: 'forks',
    testTimeout: 20_000,
  },
});
