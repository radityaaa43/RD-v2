import { defineConfig } from 'vitest/config';

// Heavy S1 tests build backends and databases in their body, and S3 teardowns stop whole stacks: under a shared host's
// load the 5 s / 10 s defaults time out work that is only slow (open-gaps, S1 load timeouts).
export default defineConfig({ test: { globalSetup: ['../../services/mock-rtgs/test/databases.ts'], testTimeout: 20_000, hookTimeout: 30_000 } });
