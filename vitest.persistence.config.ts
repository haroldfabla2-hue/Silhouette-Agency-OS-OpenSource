import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';
export default defineConfig({
    test: {
        globals: true, environment: 'node',
        include: ['tests/persistence/**/*.test.ts'], exclude: ['**/node_modules/**'],
        testTimeout: 120000, hookTimeout: 30000, retry: 0, fileParallelism: false, sequence: { shuffle: false },
    },
    resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
});
