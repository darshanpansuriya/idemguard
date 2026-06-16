import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        globals: false,
        environment: 'node',
        include: ['tests/**/*.test.ts'],
        // Expose `global.gc` so the memory-leak tests can force collection.
        pool: 'forks',
        poolOptions: { forks: { execArgv: ['--expose-gc'] } },
        // No tests exist yet (scaffold phase). Keep the pipeline green until
        // business logic and its tests are added.
        passWithNoTests: true,
        coverage: {
            provider: 'v8',
            reporter: ['text', 'html', 'lcov'],
            include: ['src/**/*.ts'],
            exclude: ['src/**/index.ts', 'src/types/**'],
            thresholds: {
                lines: 85,
                functions: 85,
                branches: 80,
                statements: 85,
            },
        },
    },
});
