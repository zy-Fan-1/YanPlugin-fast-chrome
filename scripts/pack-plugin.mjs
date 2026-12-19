import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(__dirname);
const DIST_DIR = join(ROOT_DIR, 'dist');
const STAGE_DIR = join(DIST_DIR, '_plugin_stage');

const manifest = JSON.parse(readFileSync(join(ROOT_DIR, 'yan-plugin.json'), 'utf8'));
const PLUGIN_ID = manifest.id || 'YanPlugin-fast-chrome';
const VERSION = manifest.version || '3.0.1';
const OUT_FILE = join(DIST_DIR, `${PLUGIN_ID}-${VERSION}.yan-plugin`);

function main() {
  mkdirSync(DIST_DIR, { recursive: true });
  rmSync(STAGE_DIR, { recursive: true, force: true });
  rmSync(OUT_FILE, { force: true });
  mkdirSync(STAGE_DIR, { recursive: true });

  cpSync(join(ROOT_DIR, 'yan-plugin.json'), join(STAGE_DIR, 'yan-plugin.json'));
  cpSync(join(ROOT_DIR, 'instructions.md'), join(STAGE_DIR, 'instructions.md'));
  cpSync(join(ROOT_DIR, 'skills'), join(STAGE_DIR, 'skills'), { recursive: true });
  cpSync(join(ROOT_DIR, 'mcp'), join(STAGE_DIR, 'mcp'), { recursive: true });
  cpSync(join(ROOT_DIR, 'yan-extension'), join(STAGE_DIR, 'yan-extension'), { recursive: true });
  cpSync(join(ROOT_DIR, 'package.json'), join(STAGE_DIR, 'package.json'));

  const zipTemp = join(DIST_DIR, `${PLUGIN_ID}-${VERSION}.zip`);
  rmSync(zipTemp, { force: true });

  if (process.platform === 'win32') {
    const psCmd = `Compress-Archive -Path '${join(STAGE_DIR, '*')}' -DestinationPath '${zipTemp}' -Force`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit' });
    if (existsSync(zipTemp)) {
      cpSync(zipTemp, OUT_FILE);
      rmSync(zipTemp, { force: true });
    }
  } else {
    execFileSync('zip', ['-r', '-q', OUT_FILE, '.'], { cwd: STAGE_DIR, stdio: 'inherit' });
  }

  rmSync(STAGE_DIR, { recursive: true, force: true });
  console.log(`[OK] Packed Yan plugin: ${OUT_FILE}`);
}

main();
