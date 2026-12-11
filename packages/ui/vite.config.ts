import { defineConfig } from 'vite';

// A static bundle with relative asset paths, so a host can serve it from any folder or a custom protocol.
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  build: { outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, sourcemap: false }
});
