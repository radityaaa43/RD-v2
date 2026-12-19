import { defineConfig } from 'vitest/config';

// Heavy S1 tests build backends and databases in their body, and S3 teardowns stop whole stacks: under a shared host's
// load the 5 s / 10 s defaults time out work that is only slow (open-gaps, S1 load timeouts).
// S3 and S4 run against the shared devnet, so only devnet.sh smoke and s4.sh smoke collect them: they hold the devnet
// lock and set RDV2_DEVNET_LOCKED. Any other run, a bare `vitest run` included, collects S1 alone.
export default defineConfig({
  test: {
    globalSetup: ['../../services/mock-rtgs/test/databases.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    ...(process.env.RDV2_DEVNET_LOCKED ? {} : { include: ['test/**/*.test.ts'] }),
  },
});
