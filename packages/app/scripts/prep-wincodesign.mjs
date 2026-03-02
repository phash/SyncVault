import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as https from 'node:https';

const cacheDir = path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache', 'winCodeSign');
const targetDir = path.join(cacheDir, 'winCodeSign-2.6.0');
const archivePath = path.join(cacheDir, 'winCodeSign-2.6.0.7z');
const archiveUrl =
  'https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z';
const sevenZip = new URL('../../../node_modules/7zip-bin/win/x64/7za.exe', import.meta.url).pathname.slice(1);

fs.mkdirSync(cacheDir, { recursive: true });

if (fs.existsSync(targetDir)) {
  console.log('Cache already exists:', targetDir);
  process.exit(0);
}

function extract() {
  console.log('Extracting to', targetDir, '...');
  const result = spawnSync(sevenZip, ['x', '-y', '-bd', archivePath, '-o' + targetDir], {
    encoding: 'utf8',
  });
  console.log('7-zip exit code:', result.status);
  if (result.stdout) console.log(result.stdout.slice(0, 800));

  // exit 2 = only warnings (symlinks) — actual files were extracted
  if (result.status === 0 || result.status === 2) {
    // Patch missing macOS symlinks with empty placeholder files
    const darwinLib = path.join(targetDir, 'darwin', '10.12', 'lib');
    fs.mkdirSync(darwinLib, { recursive: true });
    for (const f of ['libcrypto.dylib', 'libssl.dylib']) {
      const fp = path.join(darwinLib, f);
      if (!fs.existsSync(fp)) fs.writeFileSync(fp, '');
    }
    console.log('winCodeSign cache ready:', targetDir);
  } else {
    console.error('Extraction failed:', result.status);
    process.exit(1);
  }
}

if (fs.existsSync(archivePath)) {
  extract();
} else {
  console.log('Downloading winCodeSign-2.6.0.7z ...');

  function download(url, dest, cb) {
    https.get(url, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        download(res.headers.location, dest, cb);
        return;
      }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => { file.close(); cb(); });
    }).on('error', (err) => { console.error(err); process.exit(1); });
  }

  download(archiveUrl, archivePath, () => {
    console.log('Downloaded.');
    extract();
  });
}
