import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = dirname(__dirname);
const EXT_SRC = join(ROOT_DIR, 'yan-extension');
const MCP_SERVER = join(ROOT_DIR, 'mcp', 'server.mjs');
const LAUNCHER_VBS = join(ROOT_DIR, 'daemon', 'start-capsule.vbs');

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : '';
}

function detectYanDataDir() {
  const fromArg = getArgValue('--yan-data');
  if (fromArg) return resolve(fromArg);
  if (process.env.YAN_DATA_DIR) return resolve(process.env.YAN_DATA_DIR);

  const candidates = [
    join(homedir(), 'AppData', 'Roaming', 'Yan Agent', 'YanData'),
    join(homedir(), 'AppData', 'Local', 'Yan Agent', 'YanData'),
  ];
  return candidates.find((p) => existsSync(p)) || '';
}

function backupFile(filePath) {
  if (!existsSync(filePath)) return '';
  const bak = `${filePath}.bak-${Date.now()}`;
  copyFileSync(filePath, bak);
  return bak;
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function main() {
  const yanDataDir = detectYanDataDir();
  if (!yanDataDir || !existsSync(yanDataDir)) {
    console.error('[ERROR] 未找到 YanData 目录。请使用 --yan-data "<path-to-YanData>" 或设置 YAN_DATA_DIR。');
    process.exit(1);
  }

  console.log(`[sync-to-yan] 目标 YanData: ${yanDataDir}`);

  // 1. Ensure ~/.fast-chrome/config.json stores custom Chrome profile if provided or legacy exists
  const fcCfgDir = join(homedir(), '.fast-chrome');
  const fcCfgPath = join(fcCfgDir, 'config.json');
  const existingCfg = readJson(fcCfgPath, {});
  const explicitProfile = getArgValue('--chrome-profile') || process.env.CHROME_PROFILE_DIR || '';
  if (explicitProfile) {
    existingCfg.chromeProfileDir = explicitProfile;
    writeJson(fcCfgPath, existingCfg);
    console.log(`[OK] 已保存 Chrome Profile 路径至 ${fcCfgPath}`);
  }
  const activeProfile = existingCfg.chromeProfileDir || '';

  // 2. Sync Yan Agent UI extension (with local launcher path hint kept outside repo)
  const extDst = join(yanDataDir, 'ui-extensions', 'fast-chrome-capsule');
  mkdirSync(extDst, { recursive: true });
  for (const file of ['extension.json', 'index.css']) {
    copyFileSync(join(EXT_SRC, file), join(extDst, file));
  }
  const indexJs = readFileSync(join(EXT_SRC, 'index.js'), 'utf8');
  const localBanner = `window.__yanFastChromeLocalConfig = ${JSON.stringify({ launcherPath: LAUNCHER_VBS })};\n`;
  writeFileSync(join(extDst, 'index.js'), localBanner + indexJs, 'utf8');
  console.log(`[OK] UI 扩展已同步至 ${extDst} (v3.0.0)`);

  // 3. Register fast-chrome inside mcp/user-servers.json so it is visible in Yan Agent's MCP panel
  const mcpPath = join(yanDataDir, 'mcp', 'user-servers.json');
  const mcpCfg = readJson(mcpPath, { version: 1, servers: [] });
  if (!Array.isArray(mcpCfg.servers)) mcpCfg.servers = [];
  if (existsSync(mcpPath)) {
    const bak = backupFile(mcpPath);
    console.log(`[INFO] 已备份 user-servers.json -> ${bak}`);
  }

  const serverEntry = {
    id: 'mcp_fast_chrome',
    name: 'fast-chrome',
    command: 'node',
    args: [MCP_SERVER],
    description: 'Fast Chrome v3.0：零依赖高速 Chrome CDP MCP（批处理自愈、预热快照、无锁多标签并发；已与桌面灵动胶囊彻底解耦）。',
    enabled: true,
    ...(activeProfile ? { env: { CHROME_PROFILE_DIR: activeProfile } } : {}),
  };

  const idx = mcpCfg.servers.findIndex(
    (s) => s && (s.id === 'mcp_fast_chrome' || String(s.name || '').toLowerCase() === 'fast-chrome')
  );
  if (idx >= 0) {
    mcpCfg.servers[idx] = { ...mcpCfg.servers[idx], ...serverEntry };
    console.log('[OK] 已更新 user-servers.json 中的 fast-chrome 条目');
  } else {
    mcpCfg.servers.push(serverEntry);
    console.log('[OK] 已添加 fast-chrome 到 user-servers.json（保留原有全部 MCP 服务）');
  }
  writeJson(mcpPath, mcpCfg);

  // 4. Disable duplicate legacy fast-chrome plugin in plugins/registry.json (preserve all other entries)
  const regPath = join(yanDataDir, 'plugins', 'registry.json');
  if (existsSync(regPath)) {
    const reg = readJson(regPath, null);
    if (reg && reg.plugins && reg.plugins['fast-chrome']) {
      if (reg.plugins['fast-chrome'].enabled !== false) {
        const bak = backupFile(regPath);
        console.log(`[INFO] 已备份 registry.json -> ${bak}`);
        reg.plugins['fast-chrome'].enabled = false;
        writeJson(regPath, reg);
        console.log('[OK] 已停用 registry.json 中的旧版 fast-chrome 插件，避免同名工具冲突');
      } else {
        console.log('[INFO] registry.json 中的旧版 fast-chrome 插件已处于停用状态');
      }
    }
  }

  console.log('\n[DONE] 同步完成！请在 Yan Agent 中重载 UI 扩展并刷新 MCP 列表。');
  console.log(`[TIP]  桌面灵动胶囊启动器：${LAUNCHER_VBS}`);
}

main();
