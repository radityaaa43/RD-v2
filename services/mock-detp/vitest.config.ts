import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { globalSetup: ['../mock-rtgs/test/databases.ts'] } });
