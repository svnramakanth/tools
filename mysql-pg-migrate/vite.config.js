const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resolveToolDep } = require('./requireToolDep');

module.exports = async () => {
  const { defineConfig } = await import(pathToFileURL(resolveToolDep('vite')).href);
  const reactPlugin = await import(pathToFileURL(resolveToolDep('@vitejs/plugin-react')).href);
  const react = reactPlugin.default || reactPlugin;

  return defineConfig({
    plugins: [react()],
    publicDir: false,
    resolve: {
      alias: [
        { find: /^react$/, replacement: resolveToolDep('react') },
        { find: /^react\/jsx-runtime$/, replacement: resolveToolDep('react/jsx-runtime') },
        { find: /^react\/jsx-dev-runtime$/, replacement: resolveToolDep('react/jsx-dev-runtime') },
        { find: /^react-dom$/, replacement: resolveToolDep('react-dom') },
        { find: /^react-dom\/client$/, replacement: resolveToolDep('react-dom/client') },
      ],
    },
    server: {
      port: 5175,
      proxy: {
        '/api': 'http://localhost:8789',
      },
      fs: {
        allow: [path.resolve(__dirname, '..')],
      },
    },
    preview: {
      port: 5175,
    },
    build: {
      outDir: 'public',
      emptyOutDir: true,
    },
  });
};
