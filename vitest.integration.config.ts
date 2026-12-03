import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        include: ['test/integration/**/*.test.ts'],
        environment: 'node',
        maxWorkers: 1,
        fileParallelism: false,
        testTimeout: 120000,
        hookTimeout: 120000,
    },
})
