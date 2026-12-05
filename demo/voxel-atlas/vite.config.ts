import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

function browserZlibStubPlugin(): Plugin {
  const stubId = '\0virtual:browser-zlib-stub';

  return {
    name: 'browser-zlib-stub',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'node:zlib' || id === 'zlib') return stubId;
    },
    load(id) {
      if (id !== stubId) return;

      return `
export function deflateRawSync() {
  throw new Error('node:zlib deflateRawSync is not supported in browser builds');
}
export function inflateRawSync() {
  throw new Error('node:zlib inflateRawSync is not supported in browser builds');
}
`;
    },
  };
}

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [browserZlibStubPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5174,
    headers,
    fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] },
  },
  preview: { host: '127.0.0.1', port: 4174, headers },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  worker: {
    format: 'es',
    plugins: () => [browserZlibStubPlugin()],
  },
  build: { target: 'es2022' },
});
