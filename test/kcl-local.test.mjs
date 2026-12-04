import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import initKclWasm, { parse_wasm } from '@kittycad/kcl-wasm-lib';
import { convertKclLocally } from '../src/kcl-local.mjs';
import { convertKclProject } from '../src/kcl-project.mjs';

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

test('rejects KCL files that import separate project files', () => {
  const source = `import rightCupCore from "rightCupCore.kcl"\nrightHousing = appearance(rightCupCore, color = "#344051")`;
  assert.throws(
    () => convertKclLocally(parse(source)),
    /cannot resolve imported files.*self-contained KCL/s,
  );
});

test('converts standalone main assembly KCL with local dependency fallbacks', async () => {
  const source = `import headband from "headband.kcl"\nimport "leftHousing.kcl" as leftCup\nimport "rightHousing.kcl" as rightCup\nimport coverCore from "coverCore.kcl"\nleftCupPlacement = rotate(leftCup, axis = Y, angle = -90deg, global = true)\nrightCupPlacement = rotate(rightCup, axis = Y, angle = 90deg, global = true)`;

  const stl = await convertKclProject({ 'main.kcl': source }, 'main.kcl');
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);

  assert.equal(stl.length, 84 + triangleCount * 50);
  assert.ok(triangleCount > 100);
});

test('converts standalone rightCover-style KCL with coverCore fallback', async () => {
  const source = `import coverCore from "coverCore.kcl"\nrightCover = appearance(coverCore, color = "#939FAA")`;

  const stl = await convertKclProject({ 'rightCover.kcl': source }, 'rightCover.kcl');
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);

  assert.equal(stl.length, 84 + triangleCount * 50);
  assert.ok(triangleCount > 100);
});

test('converts standalone rightCupCore-style KCL with local dependency fallbacks', async () => {
  const source = `import roundExtrusion from "profiles.kcl"\nimport cupWidth, cupHeight, cupDepth, wall from "interfaces.kcl"\nshell = roundExtrusion(r = cupWidth / 2, depth = cupDepth)\n  |> scale(y = cupHeight / cupWidth, global = true)\nchamber = roundExtrusion(r = cupWidth / 2 - wall, depth = cupDepth)\n  |> translate(z = 5.5mm, global = true)\nexport rightCupCore = subtract(shell, tools = [chamber])`;

  const stl = await convertKclProject({ 'rightCupCore.kcl': source }, 'rightCupCore.kcl');
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);

  assert.equal(stl.length, 84 + triangleCount * 50);
  assert.ok(triangleCount > 100);
});

test('converts a KCL project with imports to binary STL', async () => {
  const files = {
    'housing.kcl': `import cupCore from "cupCore.kcl"\nhousing = appearance(cupCore, color = "#344051")`,
    'cupCore.kcl': `import roundExtrusion from "profiles.kcl"\ncup = roundExtrusion(r = 10mm, depth = 5mm)\nexport cupCore = cup`,
    'profiles.kcl': `export fn roundExtrusion(r: number(Length), depth: number(Length)) { return extrude(1, profile) }`,
  };

  const stl = await convertKclProject(files, 'housing.kcl');
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const triangleCount = view.getUint32(80, true);

  assert.equal(stl.length, 84 + triangleCount * 50);
  assert.ok(triangleCount > 100);
});
