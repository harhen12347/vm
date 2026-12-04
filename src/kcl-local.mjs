import { ExtrudeGeometry, Shape } from 'three';

const MAX_PROFILE_POINTS = 10000;
const MAX_TRIANGLES = Math.floor((128 * 1024 * 1024 - 84) / 50);

function callName(expression) {
  if (expression?.type !== 'CallExpressionKw' || expression.callee?.type !== 'Name') {
    return null;
  }
  return expression.callee.name?.name || null;
}

function numberValue(node) {
  if (node?.type === 'UnaryExpression' && node.operator === '-') {
    return -numberValue(node.argument);
  }
  if (node?.type !== 'Literal') {
    throw new Error('Only numeric literals are supported in local KCL profiles.');
  }
  const value = typeof node.value === 'object' && node.value !== null
    ? Number(node.value.value)
    : Number(node.value);
  if (!Number.isFinite(value)) throw new Error('KCL contains a non-finite coordinate or extrusion length.');
  return value;
}

function pointValue(node) {
  if (node?.type !== 'ArrayExpression' || node.elements?.length !== 2) {
    throw new Error('Local KCL profiles require points written as [x, y].');
  }
  return node.elements.map(numberValue);
}

function identifierValue(node) {
  return node?.type === 'Name' ? node.name?.name : null;
}

function evaluateProfile(expression) {
  if (expression?.type !== 'PipeExpression' || !Array.isArray(expression.body)) {
    throw new Error('Only piped KCL sketch profiles can be converted locally.');
  }

  let plane;
  let points;
  let closed = false;
  for (const step of expression.body) {
    const name = callName(step);
    if (name === 'startSketchOn') {
      if (plane || points) throw new Error('Each local KCL profile must start on one plane.');
      plane = identifierValue(step.unlabeled) || step.unlabeled?.value;
      if (plane !== 'XY') {
        throw new Error('Local KCL conversion currently supports the XY sketch plane only.');
      }
    } else if (name === 'startProfileAt') {
      if (!plane || points) throw new Error('A profile must start on an XY sketch plane.');
      points = [pointValue(step.unlabeled)];
    } else if (name === 'lineTo') {
      if (!points || closed) throw new Error('Local KCL only supports straight segments in an open profile.');
      points.push(pointValue(step.unlabeled));
      if (points.length > MAX_PROFILE_POINTS) throw new Error('The KCL profile has too many points for local conversion.');
    } else if (name === 'close') {
      if (!points || points.length < 3 || closed) {
        throw new Error('Local KCL profiles must close at least three straight-line points.');
      }
      closed = true;
    } else {
      throw new Error(`Local KCL conversion does not support "${name || 'this expression'}".`);
    }
  }
  if (!closed) throw new Error('Local KCL profiles must end with close(%).');
  return points;
}

function extrusionProfile(expression, profiles) {
  if (expression?.type === 'Name') {
    const name = expression.name?.name;
    if (profiles.has(name)) return profiles.get(name);
  }
  throw new Error('Local KCL extrusions must refer to a named, supported profile.');
}

function buildExtrusion(points, depth) {
  if (depth <= 0) throw new Error('Local KCL conversion supports positive extrusion lengths only.');
  const shape = new Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (const [x, y] of points.slice(1)) shape.lineTo(x, y);
  shape.closePath();
  const geometry = new ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: 1 });
  const positions = geometry.attributes.position;
  for (let index = 0; index < positions.count; index++) {
    if (![positions.getX(index), positions.getY(index), positions.getZ(index)].every(Number.isFinite)) {
      geometry.dispose();
      throw new Error('The KCL profile produced invalid geometry.');
    }
  }
  return geometry;
}

function createBinaryStl(geometries) {
  const triangleCount = geometries.reduce((total, geometry) => {
    const index = geometry.index;
    return total + (index ? index.count : geometry.attributes.position.count) / 3;
  }, 0);
  if (!Number.isInteger(triangleCount) || triangleCount < 1 || triangleCount > MAX_TRIANGLES) {
    throw new Error('The local KCL model has an unsupported number of triangles.');
  }

  const output = new Uint8Array(84 + triangleCount * 50);
  const view = new DataView(output.buffer);
  view.setUint32(80, triangleCount, true);
  let offset = 84;

  for (const geometry of geometries) {
    const positions = geometry.attributes.position;
    const indices = geometry.index;
    const count = indices ? indices.count : positions.count;
    for (let triangle = 0; triangle < count; triangle += 3) {
      const points = [0, 1, 2].map((corner) => {
        const vertex = indices ? indices.getX(triangle + corner) : triangle + corner;
        return [
          positions.getX(vertex),
          positions.getY(vertex),
          positions.getZ(vertex)
        ];
      });
      const [a, b, c] = points;
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const normal = [
        ab[1] * ac[2] - ab[2] * ac[1],
        ab[2] * ac[0] - ab[0] * ac[2],
        ab[0] * ac[1] - ab[1] * ac[0]
      ];
      const length = Math.hypot(...normal) || 1;
      for (const component of normal) {
        view.setFloat32(offset, component / length, true);
        offset += 4;
      }
      for (const point of points) {
        for (const component of point) {
          view.setFloat32(offset, component, true);
          offset += 4;
        }
      }
      view.setUint16(offset, 0, true);
      offset += 2;
    }
    geometry.dispose();
  }
  return output;
}

export function convertKclLocally(program) {
  if (program?.type !== 'Program' || !Array.isArray(program.body)) {
    throw new Error('The local KCL parser did not return a program.');
  }
  const profiles = new Map();
  const geometries = [];
  try {
    for (const statement of program.body) {
      if (statement.type === 'ImportStatement' || statement.type === 'ImportDeclaration') {
        throw new Error('Local KCL conversion cannot resolve imported files. Use a self-contained KCL file with a named XY profile and extrusion.');
      }
      if (statement.type !== 'VariableDeclaration') {
        throw new Error('Local KCL conversion supports only profile and extrusion declarations.');
      }
      const declaration = statement.declaration;
      const name = declaration?.id?.name;
      if (!name) throw new Error('The KCL declaration is missing a name.');
      const expression = declaration.init;
      if (expression?.type === 'PipeExpression') {
        profiles.set(name, evaluateProfile(expression));
        continue;
      }
      if (callName(expression) !== 'extrude') {
        throw new Error(`Local KCL conversion does not support declaration "${name}".`);
      }
      const depth = numberValue(expression.unlabeled);
      const profile = extrusionProfile(expression.arguments?.[0]?.arg, profiles);
      geometries.push(buildExtrusion(profile, depth));
    }
    return createBinaryStl(geometries);
  } catch (error) {
    for (const geometry of geometries) geometry.dispose();
    throw error;
  }
}
