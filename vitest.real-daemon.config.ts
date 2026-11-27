import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';
// Real-integration config: no setup files, no retries (a failure must stay a failure).
export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['tests/real/**/*.test.ts'],
        exclude: ['**/node_modules/**'],
        testTimeout: 240000,
        hookTimeout: 30000,
        retry: 0,
        fileParallelism: false,
        sequence: { shuffle: false },
    },
    resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
});
