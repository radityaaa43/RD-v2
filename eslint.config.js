import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/', '.claude/'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  { files: ['apps/backend/**/*.ts'], languageOptions: { globals: globals.node } },
  {
    // The Paladin adapter is the only application code that touches the Paladin SDK (spec §3.3, ADR-0015). S3 tests may use
    // the SDK directly, for example to deploy contracts (spec §11.2), and so may the S4 deployment's contract deployer.
    files: ['**/*.{js,ts,tsx}'],
    ignores: ['apps/backend/src/paladin.ts', 'apps/backend/s3/**', 'apps/backend/s4/ledger-contracts.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['@lfdecentralizedtrust/paladin-sdk', '@lfdecentralizedtrust/paladin-sdk/*'], message: 'Call Paladin through apps/backend/src/paladin.ts.' },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/frontend/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    extends: [reactHooks.configs.flat.recommended],
  },
);
