import { defineConfig } from 'tsup';

export default defineConfig({
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    // Overwrite in place rather than deleting dist first: consumers that link
    // this package (file:/junction) run TS watchers, and a clean creates a
    // window where dist/index.d.ts is missing — their watch build then fails
    // with TS2307 and (on Windows junctions) never recovers until restarted.
    // Publishing still gets a clean dist via the explicit `clean` step in
    // `prepublishOnly`.
    clean: false,
    treeshake: true,
    minify: false,
    target: 'node22',
    platform: 'node',
    outExtension({ format }) {
        return { js: format === 'cjs' ? '.cjs' : '.js' };
    },
});
