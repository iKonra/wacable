import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/integration/**/*.smoke.ts'],
    environment: 'node'
  }
});
