import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';
// Separate process and config for the negative control (pre-fix daemon). Same rules as the real config: no setup files, no retries.
export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['tests/control/**/*.test.ts'],
        exclude: ['**/node_modules/**'],
        testTimeout: 120000,
        hookTimeout: 30000,
        retry: 0,
        fileParallelism: false,
        sequence: { shuffle: false },
    },
    resolve: { alias: { '@': fileURLToPath(new URL('./', import.meta.url)) } },
});
