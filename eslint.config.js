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
    // The Paladin adapter is the only code that touches the Paladin SDK (spec §3.3, ADR-0015).
    files: ['**/*.{ts,tsx}'],
    ignores: ['apps/backend/src/paladin.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: '@lfdecentralizedtrust/paladin-sdk', message: 'Call Paladin through apps/backend/src/paladin.ts.' }] },
      ],
    },
  },
  {
    files: ['apps/frontend/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    extends: [reactHooks.configs.flat.recommended],
  },
);
