import path from 'node:path';
import { defineConfig, type Options } from 'tsup';

type Plugin = NonNullable<Options['esbuildPlugins']>[number];

/** Keeps imports that match out of the bundle, pointing at another file of dist/. */
const linkTo = (filter: RegExp, target: string): Plugin => ({
  name: `link:${target}`,
  setup(build) {
    build.onResolve({ filter }, (args) => (args.kind === 'entry-point' ? undefined : { path: target, external: true }));
  }
});

const base = {
  target: 'node20',
  platform: 'node',
  splitting: false,
  treeshake: true,
  // Source maps are for local debugging; package.json "files" leaves them out.
  sourcemap: true
} satisfies Options;

export default defineConfig([
  {
    ...base,
    entry: { index: 'src/index.ts', testing: 'src/testing/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    // `import.meta.url` in the CJS build and `__filename` in the ESM build.
    shims: true,
    // @noble/* (MIT) is bundled into dist: no extra runtime dependency.
    noExternal: [/^@noble\//],
    // Optional peers: loaded lazily, never bundled.
    external: ['socks', 'https-proxy-agent', 'sharp', 'jimp', 'music-metadata', 'link-preview-js', 'audio-decode', 'opusscript', '@discordjs/opus'],
    // The protobuf schema is most of the package: one copy for both builds.
    esbuildPlugins: [linkTo(/WAProto\/index\.js$/, './waproto.cjs')]
  },
  {
    ...base,
    entry: { waproto: path.join('src', 'engine', 'WAProto', 'index.js') },
    format: ['cjs'],
    treeshake: false,
    sourcemap: false,
    esbuildOptions(options) {
      options.minifyWhitespace = true;
      options.minifySyntax = true; // identifiers stay: `Message { … }` in a console.log is worth the bytes
      options.lineLimit = 500; // no 2 MB line in a stack trace
    }
  },
  {
    ...base,
    entry: { cli: 'src/cli/index.ts' },
    format: ['esm'],
    esbuildPlugins: [linkTo(/^\.\.\/index$/, './index.js')]
  }
]);
