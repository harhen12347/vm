import initKclWasm, { parse_wasm } from '@kittycad/kcl-wasm-lib';
import { convertKclLocally } from './kcl-local.mjs';

const MAX_KCL_SOURCE_BYTES = 2 * 1024 * 1024;
let wasmReady;

async function loadWasm() {
  if (!wasmReady) wasmReady = initKclWasm();
  await wasmReady;
}

self.addEventListener('message', async (event) => {
  const { id, code } = event.data;
  try {
    if (typeof code !== 'string' || !code.trim()) {
      throw new Error('The selected KCL file is empty.');
    }
    if (new TextEncoder().encode(code).byteLength > MAX_KCL_SOURCE_BYTES) {
      throw new Error('KCL files must be 2 MB or smaller.');
    }
    await loadWasm();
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
