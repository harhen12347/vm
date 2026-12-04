const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const output = path.join(root, 'dist');
const build = spawnSync(process.execPath, [path.join(__dirname, 'build-web.js')], {
  cwd: root,
  stdio: 'inherit'
});

if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status || 1);
const cadPage = path.join(output, 'cad.html');
if (!fs.existsSync(cadPage)) throw new Error('Browser build is missing the CAD converter page.');
fs.copyFileSync(cadPage, path.join(root, 'cad.html'));

const assetsOutput = path.join(output, 'assets');
const assetsRoot = path.join(root, 'assets');
if (!fs.existsSync(assetsOutput)) throw new Error('Browser build is missing CAD converter assets.');
fs.mkdirSync(assetsRoot, { recursive: true });
const cadAssetPattern = /^(?:cad-[\w-]+\.(?:js|css)|cad-kcl-worker-[\w-]+\.js|kcl_wasm_lib_bg-[\w-]+\.wasm)$/;
const builtCadAssets = new Set(fs.readdirSync(assetsOutput).filter((file) => cadAssetPattern.test(file)));
for (const file of fs.readdirSync(assetsRoot)) {
  if (cadAssetPattern.test(file) && !builtCadAssets.has(file)) {
    fs.unlinkSync(path.join(assetsRoot, file));
  }
}
for (const file of builtCadAssets) {
  fs.copyFileSync(path.join(assetsOutput, file), path.join(assetsRoot, file));
}

const files = [
  'gx-converter.html', 'gx-converter.css', 'gx-converter.js', 'gx-converter-core.mjs',
  'gx-converter-worker.js', 'printer-config.html', 'printer-config.css', 'printer-config.js',
  'printer-config-core.mjs', 'printer-profile-contract.mjs', 'printer-database.json',
  'qt-variant.mjs', 'fcfg.mjs', 'compare.mjs', 'index.mjs',
  'printer-fcfg-profile.mjs', 'printer-config-fcfg-compare.mjs',
  'slicer.html', 'slicer.css', 'slicer.js', 'slicer-transforms.mjs', 'slicer-worker.js',
  'printer-database.mjs', 'cura-engine-adapter.mjs'
];
for (const file of files) {
  const source = path.join(output, file);
  if (!fs.existsSync(source)) throw new Error('Browser build is missing a required tool asset: ' + file);
  const destination = path.join(root, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}
console.log('Published CAD Converter, Prism Slicer, Printer Profile Studio, and GX File Converter assets to the repository root for GitHub Pages.');
