import { defineConfig } from 'tsup';
import path from 'node:path';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node20',
  clean: true,
  splitting: false,
  noExternal: [/^@repo\//],
  esbuildOptions(options) {
    options.alias = {
      '@repo/core': path.resolve('../../packages/core/src/index.ts'),
      '@repo/api-client': path.resolve('../../packages/api-client/src/index.ts'),
    };
  },
});
