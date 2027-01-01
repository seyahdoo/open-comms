import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';

/** Leaves compressed copies next to the assets, which the server sends to browsers that take them. */
function compress(): Plugin {
  const assets = join(import.meta.dirname, 'dist/assets');
  return {
    name: 'compress',
    apply: 'build',
    closeBundle() {
      for (const name of readdirSync(assets).filter((n) => /\.(js|css|wasm)$/.test(n))) {
        const file = readFileSync(join(assets, name));
        writeFileSync(join(assets, `${name}.gz`), gzipSync(file, { level: 9 }));
        writeFileSync(join(assets, `${name}.br`), brotliCompressSync(file));
      }
    },
  };
}

export default defineConfig({
  plugins: [compress()],
  server: {
    // `npm run dev` talks to a server started with `cargo run`.
    proxy: { '/api': { target: 'http://localhost:8080', ws: true } },
  },
  build: {
    // Inlined assets would be blocked by the Content-Security-Policy.
    assetsInlineLimit: 0,
  },
});
