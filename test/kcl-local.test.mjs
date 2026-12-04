import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import initKclWasm, { parse_wasm } from '@kittycad/kcl-wasm-lib';
import { convertKclLocally } from '../src/kcl-local.mjs';

await initKclWasm({
  module_or_path: await readFile(new URL('../node_modules/@kittycad/kcl-wasm-lib/kcl_wasm_lib_bg.wasm', import.meta.url))
});

function parse(source) {
  const [program, errors] = parse_wasm(source);
  const fatalError = errors?.find((error) => error.severity === 'Fatal');
  if (fatalError) throw new Error(fatalError.message);
  return program;
}

const squareExtrusion = `profile = startSketchOn(XY)
  |> startProfileAt([0, 0], %)
  |> lineTo([20, 0], %)
  |> lineTo([20, 20], %)
  |> lineTo([0, 20], %)
  |> close(%)
body = extrude(10, profile)`;

test('locally converts a closed KCL profile extrusion to binary STL', () => {
  const stl = convertKclLocally(parse(squareExtrusion));
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);

  assert.equal(stl.length, 84 + triangleCount * 50);
  assert.equal(triangleCount, 12);
});

test('rejects unsupported KCL operations instead of contacting a cloud engine', () => {
  const program = parse(`${squareExtrusion}\nother = revolve(360, profile)`);
  assert.throws(() => convertKclLocally(program), /does not support declaration "other"/);
});

test('rejects profiles with unsupported sketch planes', () => {
  const source = squareExtrusion.replace('startSketchOn(XY)', 'startSketchOn(XZ)');
  assert.throws(() => convertKclLocally(parse(source)), /XY sketch plane only/);
});
