import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    include: ['tests/nimi/**/*.test.ts'],
    clearMocks: true,
    restoreMocks: true,
  },
});
