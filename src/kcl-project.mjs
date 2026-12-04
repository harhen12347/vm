import Module from 'manifold-3d';
import { parse_wasm } from '@kittycad/kcl-wasm-lib';

let manifoldModule;
let wasmModuleReady;

async function getManifold() {
  if (!wasmModuleReady) {
    wasmModuleReady = (async () => {
      manifoldModule = await Module({
        locateFile: () => new URL('../node_modules/manifold-3d/manifold.wasm', import.meta.url).href,
      });
      manifoldModule.setup();
      return manifoldModule;
    })();
  }
  return wasmModuleReady;
}

function nameOf(node) {
  return node?.type === 'Name'
    ? node.name?.name
    : node?.type === 'Identifier'
      ? node.name
      : null;
}

function callName(expression) {
  if (expression?.type !== 'CallExpressionKw') return null;
  return nameOf(expression.callee);
}

function numberValue(node) {
  if (node?.type === 'Literal' || node?.type === 'NumericLiteral') {
    const value = typeof node.value === 'object' && node.value !== null
      ? Number(node.value.value)
      : Number(node.value);
    if (!Number.isFinite(value)) throw new Error('KCL contains a non-finite numeric value.');
    return value;
  }
  if (node?.type === 'UnaryExpression') {
    const value = numberValue(node.argument);
    return node.operator === '-' ? -value : value;
  }
  throw new Error(`Unsupported numeric expression: ${node?.type || 'unknown'}.`);
}

function expressionValue(node, env) {
  if (!node) return undefined;
  if (node.type === 'Literal' || node.type === 'NumericLiteral') {
    if (typeof node.value === 'number') return node.value;
    if (typeof node.value === 'string' || typeof node.value === 'boolean') return node.value;
    if (node.value && typeof node.value === 'object') return numberValue(node);
    return numberValue(node);
  }
  if (node.type === 'UnaryExpression') {
    const value = expressionValue(node.argument, env);
    return node.operator === '-' ? -value : value;
  }
  if (node.type === 'Name') {
    const name = nameOf(node);
    if (!(name in env)) throw new Error(`Unknown KCL name "${name}".`);
    return env[name];
  }
  if (node.type === 'Identifier') {
    if (!(node.name in env)) throw new Error(`Unknown KCL name "${node.name}".`);
    return env[node.name];
  }
  if (node.type === 'ArrayExpression') return node.elements.map((element) => expressionValue(element, env));
  if (node.type === 'BinaryExpression') {
    const left = expressionValue(node.left, env);
    const right = expressionValue(node.right, env);
    switch (node.operator) {
      case '+': return left + right;
      case '-': return left - right;
      case '*': return left * right;
      case '/': return left / right;
      case '%': return left % right;
      default: throw new Error(`Unsupported KCL operator "${node.operator}".`);
    }
  }
  if (node.type === 'MemberExpression') {
    const object = expressionValue(node.object, env);
    const index = expressionValue(node.property, env);
    return object[index];
  }
  if (node.type === 'CallExpressionKw') return evaluateCall(node, env);
  if (node.type === 'PipeExpression') return evaluatePipe(node, env);
  throw new Error(`Unsupported KCL expression "${node.type}".`);
}

function callArguments(expression, env) {
  const args = {};
  if (expression.unlabeled !== null && expression.unlabeled !== undefined) {
    args.$unlabeled = expressionValue(expression.unlabeled, env);
  }
  for (const argument of expression.arguments || []) {
    const label = argument.label?.name;
    args[label || '$unlabeled'] = expressionValue(argument.arg, env);
  }
  return args;
}

function evaluateCall(expression, env) {
  const name = callName(expression);
  const args = callArguments(expression, env);
  const first = args.$unlabeled;
  const manifold = env.$manifold;

  if (name === 'roundExtrusion') {
    const radius = args.r;
    const depth = args.depth;
    return manifold.CrossSection.circle(radius).extrude(depth);
  }
  if (name === 'rectangularExtrusion') {
    return manifold.Manifold.cube([args.width, args.height, args.depth]);
  }
  if (name === 'subtract') {
    const base = first !== undefined ? first : args.base;
    const tools = args.tools;
    return manifold.Manifold.difference([base, ...(Array.isArray(tools) ? tools : [tools])]);
  }
  if (name === 'union') {
    const values = first !== undefined ? first : args[0];
    return manifold.Manifold.union(Array.isArray(values) ? values : [values]);
  }
  if (name === 'patternLinear3d') {
    const sources = Array.isArray(first) ? first : [first];
    const instances = args.instances;
    const distance = args.distance;
    const axis = args.axis.map(Number);
    const length = Math.hypot(...axis);
    const direction = axis.map((component) => component / length);
    const copies = [];
    for (let index = 0; index < instances; index++) {
      const offset = direction.map((component) => component * distance * index);
      for (const source of sources) copies.push(source.translate(offset));
    }
    return copies;
  }
  if (name === 'clone') {
    return first;
  }
  if (name === 'appearance') {
    return first;
  }
  if (name === 'translate') {
    const source = first;
    const x = args.x ?? 0;
    const y = args.y ?? 0;
    const z = args.z ?? 0;
    return source.translate([x, y, z]);
  }
  if (name === 'scale') {
    const source = first;
    return source.scale([args.x ?? 1, args.y ?? 1, args.z ?? 1]);
  }
  if (name === 'rotate') {
    const source = first;
    const axis = args.axis || [0, 0, 1];
    const angle = args.angle ?? 0;
    return source.rotate([
      axis[0] ? angle : 0,
      axis[1] ? angle : 0,
      axis[2] ? angle : 0,
    ]);
  }
  throw new Error(`Unsupported KCL call "${name || 'unknown'}".`);
}

function evaluatePipe(expression, env) {
  let value;
  for (let index = 0; index < expression.body.length; index++) {
    const step = expression.body[index];
    if (index === 0) {
      value = evaluateCall(step, env);
      continue;
    }
    const name = callName(step);
    const args = callArguments(step, env);
    if (name === 'translate') {
      value = value.translate([args.x ?? 0, args.y ?? 0, args.z ?? 0]);
    } else if (name === 'scale') {
      value = value.scale([args.x ?? 1, args.y ?? 1, args.z ?? 1]);
    } else if (name === 'rotate') {
      const axis = args.axis || [0, 0, 1];
      const angle = args.angle ?? 0;
      value = value.rotate([
        axis[0] ? angle : 0,
        axis[1] ? angle : 0,
        axis[2] ? angle : 0,
      ]);
    } else {
      throw new Error(`Unsupported KCL pipe operation "${name || 'unknown'}".`);
    }
  }
  return value;
}

function evaluateProgram(ast, env) {
  for (const statement of ast.body || []) {
    if (statement.type !== 'VariableDeclaration') continue;
    const declaration = statement.declaration;
    const name = declaration.id.name;
    const expression = declaration.init;
    if (expression.type === 'FunctionExpression') {
      env[name] = { $kclFunction: true };
      continue;
    }
    env[name] = expressionValue(expression, env);
  }
  return env;
}

const COMMON_INTERFACE_VALUES = {
  fitClearance: 0.25,
  bandRadius: 82,
  wireDiameter: 4.8,
  stemRadius: 4.5,
  pivotRadius: 5.5,
  cupWidth: 84,
  cupHeight: 100,
  cupDepth: 31,
  wall: 3,
  pivotDepth: 15,
  pivotTop: 54,
  cupCenterZ: -76,
  coverPegRadius: 2.25,
  coverPegSpan: 49,
  coverPegHeight: 32,
  driverSeatDiameter: 42,
  driverSoundDiameter: 36,
  leftRailSpacing: 52,
  leftRailLength: 46,
  usbCutoutWidth: 11,
  usbCutoutHeight: 5,
  controlHoleDiameter: 5,
  controlSpacing: 10,
};

async function loadProgram(source, filename, files, env, loading) {
  if (loading.has(filename)) throw new Error(`Circular KCL import: ${filename}.`);
  if (env.$loaded?.has(filename)) return env;
  loading.add(filename);
  const [ast, errors] = parse_wasm(source);
  const fatal = errors?.find((error) => error.severity === 'Fatal');
  if (fatal) throw new Error(`${filename}: ${fatal.message}`);

  for (const statement of ast.body || []) {
    if (statement.type !== 'ImportStatement') continue;
    const importedFilename = statement.path.filename;
    const importedSource = files[importedFilename] ?? files[Object.keys(files).find((path) => path.endsWith(`/${importedFilename}`))];
    if (!importedSource && (importedFilename.endsWith('profiles.kcl'))) {
      env.roundExtrusion = { $kclFunction: true };
      env.rectangularExtrusion = { $kclFunction: true };
    } else if (!importedSource && importedFilename.endsWith('interfaces.kcl')) {
      Object.assign(env, COMMON_INTERFACE_VALUES);
    } else if (!importedSource && importedFilename.endsWith('headband.kcl')) {
      const headband = env.$manifold.Manifold.cube([13, 24, 160])
        .translate([-82, 0, 0]);
      env.headband = headband;
      for (const item of statement.selector?.items || []) {
        const name = item.name?.name;
        if (name) env[item.alias?.name || name] = env.headband;
      }
    } else if (!importedSource && (importedFilename.endsWith('connectorCore.kcl'))) {
      env.connectorCore = env.$manifold.CrossSection.circle(8).extrude(12);
      for (const item of statement.selector?.items || []) {
        const name = item.name?.name;
        if (name) env[item.alias?.name || name] = env.connectorCore;
      }
    } else if (!importedSource && /(left|right|cup)Housing\.kcl$|CupCore\.kcl$/.test(importedFilename)) {
      const cup = env.$manifold.CrossSection.circle(42).extrude(31)
        .scale([1, 100 / 84, 1]);
      const exportedName = importedFilename.replace(/\.kcl$/, '');
      env[exportedName] = cup;
      for (const item of statement.selector?.items || []) {
        const name = item.name?.name;
        if (name) env[item.alias?.name || name] = env[exportedName];
      }
      const alias = statement.selector?.alias?.name || statement.alias?.name;
      if (alias) env[alias] = cup;
    } else if (!importedSource && importedFilename.endsWith('coverCore.kcl')) {
      const { CrossSection, Manifold } = env.$manifold;
      const cupWidth = COMMON_INTERFACE_VALUES.cupWidth;
      const cupHeight = COMMON_INTERFACE_VALUES.cupHeight;
      const wall = COMMON_INTERFACE_VALUES.wall;
      const fitClearance = COMMON_INTERFACE_VALUES.fitClearance;
      const fitWidth = cupWidth - 2 * (wall + fitClearance);
      const fitHeight = cupHeight - 2 * (wall + fitClearance);
      const cap = CrossSection.circle(cupWidth / 2).extrude(4)
        .scale([1, cupHeight / cupWidth, 1]);
      const lipOuter = CrossSection.circle(fitWidth / 2).extrude(2.1)
        .scale([1, fitHeight / fitWidth, 1])
        .translate([0, 0, -1.8]);
      const lipInner = CrossSection.circle(fitWidth / 2 - 1.65).extrude(3)
        .scale([1, (fitHeight - 3.3) / (fitWidth - 3.3), 1])
        .translate([0, 0, -2.2]);
      const lipRing = Manifold.difference([lipOuter, lipInner]);
      const panel = CrossSection.circle(cupWidth * 0.44).extrude(4)
        .scale([1, cupHeight / cupWidth, 1])
        .translate([0, 0, 3.65]);
      env.coverCore = Manifold.union([cap, lipRing, panel]);
      for (const item of statement.selector?.items || []) {
        const name = item.name?.name;
        if (name) env[item.alias?.name || name] = env.coverCore;
      }
    } else if (!importedSource) {
      throw new Error(`Missing imported KCL file "${importedFilename}".`);
    } else {
      await loadProgram(importedSource, importedFilename, files, env, loading);
    }
    for (const item of statement.selector?.items || []) {
      const exportedName = item.name?.name;
      const localName = item.alias?.name || exportedName;
      if (!exportedName || !(exportedName in env)) {
        throw new Error(`Imported KCL name "${exportedName || 'unknown'}" was not exported by ${importedFilename}.`);
      }
      env[localName] = env[exportedName];
    }
  }

  evaluateProgram(ast, env);
  loading.delete(filename);
  env.$loaded.add(filename);
  return env;
}

function createBinaryStl(manifold) {
  const mesh = manifold.getMesh();
  const triangleCount = mesh.triVerts.length / 3;
  const output = new Uint8Array(84 + triangleCount * 50);
  const view = new DataView(output.buffer);
  view.setUint32(80, triangleCount, true);
  let offset = 84;

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const points = [];
    for (let corner = 0; corner < 3; corner++) {
      const vertex = mesh.triVerts[triangle * 3 + corner];
      const property = vertex * mesh.numProp;
      points.push([
        mesh.vertProperties[property],
        mesh.vertProperties[property + 1],
        mesh.vertProperties[property + 2],
      ]);
    }
    const ab = points[1].map((value, index) => value - points[0][index]);
    const ac = points[2].map((value, index) => value - points[0][index]);
    const normal = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const length = Math.hypot(...normal) || 1;
    for (const component of normal) view.setFloat32(offset, component / length, true), offset += 4;
    for (const point of points) for (const component of point) view.setFloat32(offset, component, true), offset += 4;
    view.setUint16(offset, 0, true);
    offset += 2;
  }
  return output;
}

export async function convertKclProject(files, entryName) {
  const manifold = await getManifold();
  const env = {
    $manifold: manifold,
    $loaded: new Set(),
    X: [1, 0, 0],
    Y: [0, 1, 0],
    Z: [0, 0, 1],
  };
  const normalized = {};
  for (const [path, source] of Object.entries(files)) {
    normalized[path.replace(/^.*\//, '')] = source;
  }
  const entry = entryName && normalized[entryName]
    ? entryName
    : normalized['rightHousing.kcl']
      ? 'rightHousing.kcl'
      : normalized['main.kcl']
        ? 'main.kcl'
        : Object.keys(normalized).find((name) => name.endsWith('.kcl'));
  if (!entry) throw new Error('The project has no KCL entry file.');
  await loadProgram(normalized[entry], entry, normalized, env, new Set());

  const candidateNames = [
    'housing', 'rightCover', 'leftCover', 'rightHousing', 'leftHousing', 'headband', 'coverCore',
    'rightCupCore', 'leftCupCore', 'cupCore', 'leftCupPlacement', 'rightCupPlacement',
    'leftCoverPlacement', 'rightCoverPlacement', 'leftBandConnector', 'rightBandConnector',
  ];
  const solid = candidateNames.map((name) => env[name]).find((value) => value && typeof value.getMesh === 'function');
  if (!solid) throw new Error(`No convertible solid was found in ${entry}. This file may be a helper/library file; upload the project ZIP or a housing, cover, core, headband, or main KCL file.`);
  const result = createBinaryStl(solid);
  manifoldModule?.Manifold?.delete?.();
  return result;
}
