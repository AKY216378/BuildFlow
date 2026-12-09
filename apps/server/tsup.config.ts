import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // The shared workspace package ships TypeScript source, so it must be bundled in.
  // Everything else (fastify, better-sqlite3 native module, genai SDK) stays external.
  noExternal: ['@buildflow/shared'],
});
