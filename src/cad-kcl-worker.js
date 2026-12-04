import initKclWasm, { Context, parse_wasm } from '@kittycad/kcl-wasm-lib';
import { encode } from '@msgpack/msgpack';

const API_URL = 'wss://api.zoo.dev/ws/modeling/commands?webrtc=false&geometry_only=true';
const MAX_KCL_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_STL_BYTES = 128 * 1024 * 1024;
const EXECUTOR_SETTINGS = JSON.stringify({
  settings: {
    modeling: {
      enable_ssao: false
    }
  }
});
let wasmReady;
let conversionInProgress = false;

function decodeMessage(data) {
  if (typeof data === 'string') return Promise.resolve(data);
  if (data instanceof ArrayBuffer) return Promise.resolve(new TextDecoder().decode(data));
  if (ArrayBuffer.isView(data)) {
    return Promise.resolve(new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  }
  if (data instanceof Blob) return data.text();
  return Promise.reject(new Error('Zoo returned an unsupported modeling message.'));
}

function toErrorMessage(error) {
  let message = error instanceof Error ? error.message : error;
  if (typeof message === 'string') {
    try {
      const parsed = JSON.parse(message);
      message = parsed;
    } catch {
      return message;
    }
  }
  if (message && typeof message === 'object') {
    const details = message.details?.msg;
    const nestedMessage = message.error?.message || message.error?.details?.msg;
    const errorMessages = Array.isArray(message.errors)
      ? message.errors.map((item) => item.message || item.details?.msg).filter(Boolean)
      : [];
    const messages = [message.message, message.error, nestedMessage, details, ...errorMessages]
      .filter((item) => typeof item === 'string' && item.length);
    if (messages.length) return [...new Set(messages)].join('; ');
    return JSON.stringify(message);
  }
  if (typeof message === 'string') return message;
  return 'KCL conversion failed. Check your model and Zoo / KittyCAD account access.';
}

async function loadWasm() {
  if (!wasmReady) wasmReady = initKclWasm();
  await wasmReady;
}

async function createEngineConnection(apiKey) {
  const socket = new WebSocket(API_URL);
  socket.binaryType = 'arraybuffer';
  const pendingCommands = new Map();
  let resolveReady;
  let rejectReady;
  let readySettled = false;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const settleReady = (error) => {
    if (readySettled) return;
    readySettled = true;
    if (error) rejectReady(error);
    else resolveReady();
  };

  const rejectPending = (error) => {
    for (const command of pendingCommands.values()) {
      clearTimeout(command.timeout);
      command.reject(error);
    }
    pendingCommands.clear();
  };

  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({
      type: 'headers',
      headers: { Authorization: `Bearer ${apiKey}` }
    }));
  }, { once: true });

  socket.addEventListener('message', (event) => {
    decodeMessage(event.data).then((text) => {
      let response;
      try {
        response = JSON.parse(text);
      } catch {
        settleReady(new Error('Zoo returned an unreadable modeling response.'));
        rejectPending(new Error('Zoo returned an unreadable modeling response.'));
        return;
      }

      const errors = Array.isArray(response.errors) ? response.errors : [];
      const authError = errors.find((item) => item.error_code === 'auth_token_invalid');
      if (authError) {
        const error = new Error('Zoo / KittyCAD rejected this API key.');
        settleReady(error);
        rejectPending(error);
        return;
      }

      if (response.resp?.type === 'modeling_session_data') settleReady();
      const requestId = response.request_id
        || Array.from(pendingCommands.keys()).find((id) => text.includes(id));
      if (requestId && pendingCommands.has(requestId)) {
        const pending = pendingCommands.get(requestId);
        pendingCommands.delete(requestId);
        clearTimeout(pending.timeout);
        pending.resolve(encode(response));
      }
    }).catch((error) => {
      settleReady(error);
      rejectPending(error);
    });
  });

  socket.addEventListener('error', () => {
    const error = new Error('Could not connect to Zoo / KittyCAD. Check your internet connection and try again.');
    settleReady(error);
    rejectPending(error);
  });

  socket.addEventListener('close', (event) => {
    const detail = event.reason ? ` (${event.reason})` : '';
    const error = new Error(`The Zoo modeling session closed${detail}.`);
    settleReady(error);
    rejectPending(error);
  });

  const pingTimer = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
  }, 4000);

  const timeout = setTimeout(() => {
    settleReady(new Error('Timed out waiting for Zoo / KittyCAD to start a modeling session.'));
  }, 20000);

  try {
    await ready;
  } catch (error) {
    clearTimeout(timeout);
    clearInterval(pingTimer);
    socket.close();
    throw error;
  }
  clearTimeout(timeout);

  const engineManager = {
    geometry_only: () => true,
    fireModelingCommandFromWasm(_id, _range, command) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error('The Zoo modeling session is not connected.');
      socket.send(command);
    },
    sendModelingCommandFromWasm(id, _range, command) {
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('The Zoo modeling session is not connected.'));
      }
      if (pendingCommands.has(id)) return Promise.reject(new Error('Duplicate modeling command ID.'));
      return new Promise((resolve, reject) => {
        const commandTimeout = setTimeout(() => {
          pendingCommands.delete(id);
          reject(new Error('Zoo did not respond to a modeling command in time.'));
        }, 60000);
        pendingCommands.set(id, { resolve, reject, timeout: commandTimeout });
        try {
          socket.send(command);
        } catch (error) {
          pendingCommands.delete(id);
          clearTimeout(commandTimeout);
          reject(error);
        }
      });
    },
    async startNewSession() {}
  };

  return {
    engineManager,
    close() {
      clearInterval(pingTimer);
      rejectPending(new Error('The Zoo modeling session was closed.'));
      socket.close();
    }
  };
}

async function convert(code, apiKey) {
  const sourceBytes = new TextEncoder().encode(code);
  if (sourceBytes.byteLength > MAX_KCL_SOURCE_BYTES) {
    throw new Error('KCL files must be 2 MB or smaller.');
  }
  await loadWasm();
  const [program, parseErrors] = parse_wasm(code);
  const fatalParseError = parseErrors?.find((error) => error.severity === 'Fatal');
  if (fatalParseError) throw new Error(fatalParseError.message);

  const connection = await createEngineConnection(apiKey);
  const fileSystem = {
    async readFile() {
      return new TextEncoder().encode(code);
    },
    async exists() {
      return false;
    },
    async getAllFiles() {
      return [code];
    }
  };
  let context;
  try {
    context = new Context(connection.engineManager, fileSystem);
    await context.execute(JSON.stringify(program), 'main.kcl', EXECUTOR_SETTINGS);
    const exported = await context.export(
      JSON.stringify({ type: 'stl', units: 'mm' }),
      EXECUTOR_SETTINGS,
      null
    );
    const stlFile = Array.from(exported).find((file) => /\.stl$/i.test(file.name));
    if (!stlFile || !(stlFile.contents instanceof Uint8Array) || !stlFile.contents.length) {
      throw new Error('Zoo did not return an STL file for this KCL model.');
    }
    if (stlFile.contents.length > MAX_STL_BYTES) {
      throw new Error('The generated STL exceeds the 128 MB download limit.');
    }
    const stl = Uint8Array.from(stlFile.contents);
    if (stl.length >= 84) {
      const triangleCount = new DataView(stl.buffer, stl.byteOffset, stl.byteLength).getUint32(80, true);
      if (triangleCount > 0 && stl.length === 84 + triangleCount * 50) return stl;
    }
    const ascii = new TextDecoder().decode(stl);
    const vertexCount = ascii.match(/\bvertex\b/gi)?.length || 0;
    if (/^\s*solid\b/i.test(ascii) && /\bendsolid\b/i.test(ascii) && vertexCount >= 3 && vertexCount % 3 === 0) {
      return stl;
    }
    throw new Error('Zoo returned an invalid STL mesh.');
  } finally {
    context?.free();
    connection.close();
  }
}

self.addEventListener('message', async (event) => {
  const { id, code, apiKey } = event.data;
  if (conversionInProgress) {
    self.postMessage({ id, error: 'Another KCL conversion is already running.' });
    return;
  }
  conversionInProgress = true;
  try {
    if (typeof code !== 'string' || !code.trim()) throw new Error('The selected KCL file is empty.');
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('Enter a Zoo / KittyCAD API key to convert KCL.');
    const stl = await convert(code, apiKey.trim());
    self.postMessage({ id, stl }, [stl.buffer]);
  } catch (error) {
    self.postMessage({ id, error: toErrorMessage(error) });
  } finally {
    conversionInProgress = false;
  }
});
