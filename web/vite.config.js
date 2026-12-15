import { defineConfig } from 'vite';

/**
 * En mode build (GitHub Pages / Vercel), Vite bundle toutes les dépendances npm
 * et injecte VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY via import.meta.env.
 * On retire donc uniquement les shims locaux sans Node (importmap CDN + env-config.js)
 * afin d'éviter tout 404 en production tout en conservant la compatibilité locale Python.
 */
function stripLocalStaticShimsOnBuild() {
  return {
    name: 'strip-local-static-shims-on-build',
    apply: 'build',
    transformIndexHtml(html) {
      return html
        .replace(/<script\s+type="importmap">[\s\S]*?<\/script>\s*/i, '')
        .replace(/<script\s+src="\.\/env-config\.js"><\/script>\s*/i, '');
    },
  };
}

export default defineConfig({
  // Chemin relatif : fonctionne sous https://alexsem7.github.io/pjt-scan-db/ ET à la racine Vercel
  base: './',
  plugins: [stripLocalStaticShimsOnBuild()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
