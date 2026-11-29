// Bundles the extension host, webview, and standalone agent hook for VS Code.
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: ['src/extension/extension.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['vscode'],
  outfile: 'dist/extension.js',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const webviewConfig = {
  entryPoints: ['src/webview/flow-canvas.tsx'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  loader: { '.css': 'css' },
  outdir: 'dist/webview',
  sourcemap: !production,
  minify: production,
  define: {
    'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
  },
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const hookConfig = {
  entryPoints: ['src/hooks/capture-turn.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/hook-capture.cjs',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const uninstallConfig = {
  entryPoints: ['src/hooks/uninstall.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'dist/uninstall.cjs',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

// Build the hook independently while the host and webview are still under development.
const targets = process.argv.includes('--hook') ? [hookConfig] : [extensionConfig, webviewConfig, hookConfig, uninstallConfig];

// Use the same targets for the watch and one-time build paths.
async function main() {
  if (watch) {
    const contexts = await Promise.all(targets.map((config) => esbuild.context(config)));
    await Promise.all(contexts.map((context) => context.watch()));
    console.log('[build] watching source files...');
    return;
  }

  await Promise.all(targets.map((config) => esbuild.build(config)));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
