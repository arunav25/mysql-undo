import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/setup/build.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The MySQL servers are shared. A binlog reader refuses a range that holds a compressed or partial event,
    // from any database, so test files must not write to the same binlog at the same time.
    fileParallelism: false,
  },
});
