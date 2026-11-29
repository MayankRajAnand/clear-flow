/**
 * css-imports.d.ts tells TypeScript that `.css` module imports in `./flow-canvas.tsx`
 * (such as `./flow-canvas.css` and `@xyflow/react/dist/style.css`) are valid.
 * At build time, `scripts/build.mjs` bundles them with esbuild's CSS loader into `dist/webview/flow-canvas.css`.
 */
declare module '*.css';
