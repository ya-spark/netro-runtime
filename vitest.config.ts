import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Hosted Windows runners can be several times slower than the others.
    testTimeout: 20_000,
    include: ['{packages,plugins,eslint}/**/*.test.{js,ts,tsx}'],
    exclude: [...configDefaults.exclude, '**/dist/**'],
  },
});
