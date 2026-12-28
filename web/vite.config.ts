import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // `npm run dev` talks to a server started with `cargo run`.
    proxy: { '/api': { target: 'http://localhost:8080', ws: true } },
  },
  build: {
    // Inlined assets would be blocked by the Content-Security-Policy.
    assetsInlineLimit: 0,
  },
});
