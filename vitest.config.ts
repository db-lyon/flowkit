import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    // Source tests run real git; Windows CI runners are slow at it.
    testTimeout: 30_000,
  },
});
