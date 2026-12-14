import { defineConfig } from 'vite'

// base './' so packaged assets resolve relative to index.html inside the .ehpk
export default defineConfig({
  base: './',
  // The bundle ships inside the .ehpk and loads from local disk, so one ~1 MB chunk is fine.
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
