import initKclWasm, { parse_wasm } from '@kittycad/kcl-wasm-lib';
import { unzipSync } from 'fflate';
import { convertKclLocally } from './kcl-local.mjs';
import { convertKclProject } from './kcl-project.mjs';

const MAX_KCL_SOURCE_BYTES = 2 * 1024 * 1024;
let wasmReady;

async function loadWasm() {
  if (!wasmReady) wasmReady = initKclWasm();
  await wasmReady;
}

self.addEventListener('message', async (event) => {
  const { id, code } = event.data;
  try {
    await loadWasm();
    if (event.data.zip) {
      const zip = unzipSync(new Uint8Array(event.data.zip));
      const files = {};
      for (const [path, bytes] of Object.entries(zip)) {
        if (path.endsWith('.kcl')) {
          const name = path.replace(/^.*\//, '');
          files[name] = new TextDecoder().decode(bytes);
        }
      }
      const entryName = event.data.entryName || null;
      const stl = await convertKclProject(files, entryName);
      self.postMessage({ id, stl }, [stl.buffer]);
      return;
    }
    if (typeof code !== 'string' || !code.trim()) {
      throw new Error('The selected KCL file is empty.');
    }
    const entryName = event.data.entryName || null;
    if (!entryName) {
      const [program] = parse_wasm(code);
      const hasImportSyntax = /^\s*import\b/m.test(code);
      const hasImports = hasImportSyntax || program?.body?.some((statement) =>
        statement.type === 'ImportStatement' || statement.type === 'ImportDeclaration'
      );
      if (hasImports) {
        const filename = event.data.filename || 'model.kcl';
        const stl = await convertKclProject({ [filename]: code }, filename);
        self.postMessage({ id, stl }, [stl.buffer]);
        return;
      }
    }
    if (new TextEncoder().encode(code).byteLength > MAX_KCL_SOURCE_BYTES) {
      throw new Error('KCL files must be 2 MB or smaller.');
    }
    const [program, errors] = parse_wasm(code);
    const fatalError = errors?.find((error) => error.severity === 'Fatal');
    if (fatalError) throw new Error(fatalError.message);
    const stl = convertKclLocally(program);
    self.postMessage({ id, stl }, [stl.buffer]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    self.postMessage({ id, error: message });
  }
});
