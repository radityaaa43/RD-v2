import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { globalSetup: ['../../services/mock-rtgs/test/databases.ts'] } });
