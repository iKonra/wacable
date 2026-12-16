import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  target: 'node20',
  platform: 'node',
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  // `import.meta.url` in the CJS build and `__filename` in the ESM build.
  shims: true,
  // Optional peers: loaded lazily, never bundled.
  external: ['socks', 'https-proxy-agent', 'sharp', 'jimp', 'music-metadata', 'link-preview-js', 'audio-decode']
});
