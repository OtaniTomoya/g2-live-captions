import { defineConfig } from 'vite'

// base './' so packaged assets resolve relative to index.html inside the .ehpk
export default defineConfig({
  base: './',
  build: { target: 'es2022' },
})
