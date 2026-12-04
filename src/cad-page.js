import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_KCL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 50;

const fileInput = document.querySelector('#file-input');
const dropzone = document.querySelector('#dropzone');
const convertButton = document.querySelector('#convert-button');
const progress = document.querySelector('#progress');
const progressBar = document.querySelector('#conversion-progress');
const results = document.querySelector('#results');
const apiKeyInput = document.querySelector('#api-key');
const remoteConsent = document.querySelector('#remote-consent');
const apiKeyPanel = document.querySelector('#api-key-panel');
const privacyCopy = document.querySelector('#privacy-copy');
const previewTitle = document.querySelector('#preview-title');
const previewStats = document.querySelector('#preview-stats');
const previewCanvas = document.querySelector('#preview-canvas');
const previewEmpty = document.querySelector('#preview-empty');
const converter = new Worker('./cad-worker.js');
let kclWorker;
let nextKclRequestId = 0;
let format = 'sldprt';
let files = [];
let busy = false;
let previewRenderer;
let previewScene;
let previewCamera;
let previewControls;
let previewMesh;
let animationFrame;
const previewBlobs = new Map();
const downloadUrls = new Set();
const pendingKclConversions = new Map();
let pendingConversion = null;

converter.addEventListener('message', (event) => {
  if (!pendingConversion) return;
  const { resolve, reject } = pendingConversion;
  pendingConversion = null;
  if (event.data.error) reject(new Error(event.data.error));
  else resolve(new Blob([event.data.stl], { type: 'model/stl' }));
});

converter.addEventListener('error', (event) => {
  if (!pendingConversion) return;
  pendingConversion.reject(new Error(event.message || 'The CAD converter worker stopped unexpectedly.'));
  pendingConversion = null;
});

function convertSldprtInBrowser(input) {
  return new Promise((resolve, reject) => {
    pendingConversion = { resolve, reject };
    try {
      converter.postMessage(input, [input]);
    } catch (error) {
      pendingConversion = null;
      reject(error);
    }
  });
}

function getKclWorker() {
  if (kclWorker) return kclWorker;

  kclWorker = new Worker(new URL('./cad-kcl-worker.js', import.meta.url), { type: 'module' });
  kclWorker.addEventListener('message', (event) => {
    const { id, error, stl } = event.data;
    const pending = pendingKclConversions.get(id);
    if (!pending) return;
    pendingKclConversions.delete(id);
    if (error) pending.reject(new Error(error));
    else pending.resolve(new Blob([stl], { type: 'model/stl' }));
  });
  kclWorker.addEventListener('error', (event) => {
    for (const pending of pendingKclConversions.values()) {
      pending.reject(new Error(event.message || 'The KCL converter worker stopped unexpectedly.'));
    }
    pendingKclConversions.clear();
    kclWorker.terminate();
    kclWorker = undefined;
  });
  return kclWorker;
}

async function convertKclRemotely(file, apiKey) {
  const id = ++nextKclRequestId;
  const code = await file.text();
  return new Promise((resolve, reject) => {
    pendingKclConversions.set(id, { resolve, reject });
    try {
      getKclWorker().postMessage({ id, code, apiKey });
    } catch (error) {
      pendingKclConversions.delete(id);
      reject(error);
    }
  });
}

function clearDownloads() {
  for (const url of downloadUrls) URL.revokeObjectURL(url);
  downloadUrls.clear();
}

function clearPreview() {
  if (previewMesh) {
    previewScene.remove(previewMesh);
    previewMesh.geometry.dispose();
    previewMesh.material.dispose();
    previewMesh = undefined;
  }
  previewCanvas.hidden = true;
  previewEmpty.hidden = false;
  previewTitle.textContent = 'Your mesh will appear here';
  previewStats.textContent = '';
}

function showEmpty() {
  const message = document.createElement('p');
  message.className = 'empty';
  message.textContent = 'Your selected files and downloads will appear here.';
  results.replaceChildren(message);
}

function addResultRow(file, index, initialStatus = 'Ready to convert', isError = false) {
  const row = document.createElement('div');
  row.className = 'file-row';
  row.dataset.index = String(index);

  const name = document.createElement('span');
  name.className = 'file-name';
  name.title = file.name;
  name.textContent = file.name;

  const status = document.createElement('span');
  status.className = `file-status${isError ? ' error' : ''}`;
  status.dataset.status = '';
  status.textContent = initialStatus;

  const preview = document.createElement('button');
  preview.className = 'preview-button';
  preview.type = 'button';
  preview.hidden = true;
  preview.dataset.preview = '';
  preview.textContent = 'Preview';

  const download = document.createElement('a');
  download.className = 'download';
  download.hidden = true;
  download.textContent = 'Download STL';

  row.append(name, status, preview, download);
  results.append(row);
  return row;
}

function isValidFile(file) {
  return format === 'sldprt' ? /\.sldprt$/i.test(file.name) : /\.kcl$/i.test(file.name);
}

function getFileLimit() {
  return format === 'sldprt' ? MAX_FILE_BYTES : MAX_KCL_FILE_BYTES;
}

function updateConvertButton() {
  const readyCount = files.filter((file) => file.size <= getFileLimit()).length;
  const authorized = format === 'sldprt' || (apiKeyInput.value.trim() && remoteConsent.checked);
  convertButton.disabled = busy || !readyCount || !authorized;
}

function setFiles(selection) {
  if (busy) return;
  clearDownloads();
  previewBlobs.clear();
  clearPreview();
  const selected = Array.from(selection);
  const valid = selected.filter(isValidFile);
  const invalidCount = selected.length - valid.length;
  files = valid.slice(0, MAX_FILES);

  results.replaceChildren();
  if (!files.length) showEmpty();

  files.forEach((file, index) => {
    if (file.size > getFileLimit()) {
      const maxMb = getFileLimit() / 1024 / 1024;
      addResultRow(file, index, `File exceeds the ${maxMb} MB limit.`, true);
    } else {
      addResultRow(file, index);
    }
  });

  const oversizedCount = files.filter((file) => file.size > getFileLimit()).length;
  const tooManyCount = Math.max(0, valid.length - MAX_FILES);
  const fileLabel = format === 'sldprt' ? 'SLDPRT' : 'KCL';
  const notices = [];
  if (invalidCount) notices.push(`${invalidCount} unsupported file${invalidCount === 1 ? '' : 's'} skipped`);
  if (tooManyCount) notices.push(`only the first ${MAX_FILES} ${fileLabel} files selected`);
  if (oversizedCount) notices.push(`${oversizedCount} file${oversizedCount === 1 ? '' : 's'} exceed the size limit`);
  const readyCount = files.length - oversizedCount;
  progressBar.hidden = true;
  progressBar.value = 0;
  updateConvertButton();
  progress.textContent = notices.length
    ? `${notices.join('; ')}${readyCount ? `. ${readyCount} ready to convert.` : '.'}`
    : readyCount ? `${readyCount} file${readyCount === 1 ? '' : 's'} ready to convert.` : `Choose one or more .${fileLabel} files.`;
  fileInput.value = '';
}

function startPreview() {
  if (previewRenderer) return;
  previewRenderer = new THREE.WebGLRenderer({ canvas: previewCanvas, antialias: true, alpha: true });
  previewRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  previewScene = new THREE.Scene();
  previewCamera = new THREE.PerspectiveCamera(42, 1, 0.1, 100000);
  previewCamera.position.set(1, 1, 1);
  previewScene.add(new THREE.HemisphereLight(0xdfe7ff, 0x35384b, 2));
  const keyLight = new THREE.DirectionalLight(0xffffff, 3);
  keyLight.position.set(3, 5, 6);
  previewScene.add(keyLight);
  previewControls = new OrbitControls(previewCamera, previewCanvas);
  previewControls.enableDamping = true;
  previewControls.autoRotate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  previewControls.autoRotateSpeed = 1.1;

  const resize = () => {
    const { width, height } = previewCanvas.getBoundingClientRect();
    if (!width || !height) return;
    previewRenderer.setSize(width, height, false);
    previewCamera.aspect = width / height;
    previewCamera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(previewCanvas.parentElement);
  resize();

  const render = () => {
    previewControls.update();
    previewRenderer.render(previewScene, previewCamera);
    animationFrame = requestAnimationFrame(render);
  };
  render();
}

function renderPreview(blob, fileName) {
  try {
    startPreview();
    if (previewMesh) {
      previewScene.remove(previewMesh);
      previewMesh.geometry.dispose();
      previewMesh.material.dispose();
      previewMesh = undefined;
    }
    blob.arrayBuffer().then((buffer) => {
      const geometry = new STLLoader().parse(buffer);
      geometry.computeBoundingBox();
      geometry.center();
      const size = geometry.boundingBox.getSize(new THREE.Vector3());
      const largestDimension = Math.max(size.x, size.y, size.z, 1);
      const material = new THREE.MeshStandardMaterial({ color: 0xaaa1ff, metalness: 0.18, roughness: 0.42 });
      previewMesh = new THREE.Mesh(geometry, material);
      previewScene.add(previewMesh);
      previewCamera.position.set(largestDimension * 1.7, largestDimension * 1.35, largestDimension * 1.7);
      previewCamera.near = largestDimension / 1000;
      previewCamera.far = largestDimension * 100;
      previewCamera.updateProjectionMatrix();
      previewControls.target.set(0, 0, 0);
      previewControls.update();
      previewTitle.textContent = fileName;
      previewStats.textContent = `${Math.round(geometry.attributes.position.count / 3).toLocaleString()} triangles · ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} mm`;
      previewCanvas.hidden = false;
      previewEmpty.hidden = true;
    }).catch((error) => {
      previewEmpty.textContent = `Preview unavailable: ${error.message}`;
      previewEmpty.hidden = false;
      previewCanvas.hidden = true;
      previewTitle.textContent = fileName;
      previewStats.textContent = '';
    });
  } catch (error) {
    previewEmpty.textContent = `Preview unavailable: ${error.message}`;
    previewEmpty.hidden = false;
    previewCanvas.hidden = true;
    previewTitle.textContent = fileName;
    previewStats.textContent = '';
  }
}

function setFormat(nextFormat) {
  if (busy || nextFormat === format) return;
  format = nextFormat;
  const isKcl = format === 'kcl';
  for (const option of document.querySelectorAll('.format-option')) {
    const active = option.dataset.format === format;
    option.classList.toggle('active', active);
    option.setAttribute('aria-pressed', String(active));
  }
  fileInput.accept = isKcl ? '.kcl' : '.sldprt';
  document.querySelector('#drop-title').textContent = isKcl ? 'Drop your KCL model files here' : 'Drop your SLDPRT files here';
  document.querySelector('#file-limits').textContent = isKcl
    ? `Up to ${MAX_FILES} files · ${MAX_KCL_FILE_BYTES / 1024 / 1024} MB per file · single-file models only`
    : `Up to ${MAX_FILES} files · ${MAX_FILE_BYTES / 1024 / 1024} MB per file`;
  apiKeyPanel.hidden = !isKcl;
  privacyCopy.textContent = isKcl
    ? 'KCL conversion runs on Zoo / KittyCAD’s remote modeling engine. Your source and API key are sent directly to that service; neither is saved by this page.'
    : 'SLDPRT files are converted locally in your browser and never uploaded. Some unsupported or damaged parts may not convert.';
  apiKeyInput.value = '';
  remoteConsent.checked = false;
  setFiles([]);
}

fileInput.addEventListener('change', () => setFiles(fileInput.files));

for (const option of document.querySelectorAll('.format-option')) {
  option.addEventListener('click', () => setFormat(option.dataset.format));
}

for (const eventName of ['dragenter', 'dragover']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.add('dragging');
  });
}

for (const eventName of ['dragleave', 'drop']) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (eventName === 'drop') setFiles(event.dataTransfer.files);
    dropzone.classList.remove('dragging');
  });
}

results.addEventListener('click', (event) => {
  const button = event.target.closest('[data-preview]');
  if (!button) return;
  const index = Number(button.closest('[data-index]').dataset.index);
  const blob = previewBlobs.get(index);
  if (blob) renderPreview(blob, files[index].name.replace(/\.(sldprt|kcl)$/i, '') + '.stl');
});

apiKeyInput.addEventListener('input', updateConvertButton);
remoteConsent.addEventListener('change', updateConvertButton);

convertButton.addEventListener('click', async () => {
  if (busy) return;
  const convertible = files.filter((file) => file.size <= getFileLimit());
  if (!convertible.length) return;
  const apiKey = format === 'kcl' ? apiKeyInput.value.trim() : '';
  if (format === 'kcl' && (!apiKey || !remoteConsent.checked)) {
    progress.textContent = 'Enter your Zoo / KittyCAD API key and confirm remote processing to convert KCL.';
    return;
  }

  busy = true;
  fileInput.disabled = true;
  convertButton.disabled = true;
  progressBar.hidden = false;
  progressBar.value = 0;
  let convertedCount = 0;
  let failedCount = 0;
  let processedCount = 0;

  for (const [index, file] of files.entries()) {
    if (file.size > getFileLimit()) continue;
    processedCount++;
    const row = results.querySelector(`[data-index="${index}"]`);
    const status = row.querySelector('[data-status]');
    const download = row.querySelector('.download');
    status.classList.remove('error');
    status.textContent = `Converting ${processedCount} of ${convertible.length}…`;
    progress.textContent = format === 'kcl'
      ? `Connecting to Zoo / KittyCAD for ${file.name}…`
      : `Converting ${file.name} locally…`;

    try {
      const blob = format === 'kcl'
        ? await convertKclRemotely(file, apiKey)
        : await convertSldprtInBrowser(await file.arrayBuffer());
      const url = URL.createObjectURL(blob);
      downloadUrls.add(url);
      download.href = url;
      download.download = `${file.name.replace(/\.(sldprt|kcl)$/i, '') || 'model'}.stl`;
      download.hidden = false;
      const preview = row.querySelector('[data-preview]');
      preview.hidden = false;
      previewBlobs.set(index, blob);
      status.textContent = `Ready · ${blob.size.toLocaleString()} bytes`;
      convertedCount++;
    } catch (error) {
      status.textContent = `Failed: ${error.message}`;
      status.classList.add('error');
      failedCount++;
    }
    progressBar.value = processedCount / convertible.length * 100;
  }

  busy = false;
  fileInput.disabled = false;
  updateConvertButton();
  progress.textContent = `Finished: ${convertedCount} of ${convertible.length} converted${failedCount ? ` · ${failedCount} failed` : ''}. Preview or download each STL below.`;
  if (format === 'kcl') {
    apiKeyInput.value = '';
    remoteConsent.checked = false;
    updateConvertButton();
  }
});

window.addEventListener('beforeunload', () => {
  clearDownloads();
  converter.terminate();
  kclWorker?.terminate();
  cancelAnimationFrame(animationFrame);
  previewControls?.dispose();
  previewRenderer?.dispose();
});
