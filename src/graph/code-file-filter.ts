// Pure syntactic classifier separating executable source files from config, documentation, data, and binary assets.
// Non-code files are excluded from LSP symbol queries and stay in `model.notCode` unless connected to a code node in the flow.

const NON_CODE_EXTS = new Set([
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson',
  'md', 'mdx', 'markdown', 'txt', 'rst', 'adoc',
  'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'config', 'properties',
  'xml', 'plist', 'csv', 'tsv', 'lock', 'env', 'log', 'tsbuildinfo',
  'patch', 'diff', 'pem', 'key',
  'sqlite', 'db', 'wasm', 'pyc', 'jar',
  'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf',
  'woff', 'woff2', 'ttf', 'eot', 'otf',
  'mp3', 'mp4', 'wav', 'webm',
  'zip', 'tar', 'gz', 'vsix', 'map',
]);

export function isCodeFile(path: string): boolean {
  const base = path.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  if (!base || /^\.env(?:\.|$)/i.test(base)) return false;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return ext.length > 0 && !NON_CODE_EXTS.has(ext);
}
