import {
  CDP_BASE,
  CDP_PORT,
  PROFILE_DIR,
  ensureChromeRunning,
  findChromePath,
  isCdpAlive,
} from './cdp.mjs';

async function main() {
  console.log(`[fast-chrome-mcp] 检测本机 Chrome CDP 调试端口 ${CDP_PORT} ...`);

  if (await isCdpAlive()) {
    const ver = await fetch(`${CDP_BASE}/json/version`).then((r) => r.json()).catch(() => ({}));
    const tabs = await fetch(`${CDP_BASE}/json/list`).then((r) => r.json()).catch(() => []);
    const pageCount = Array.isArray(tabs) ? tabs.filter((t) => t.type === 'page').length : 0;
    console.log(`[OK] 调试 Chrome 已在运行: ${ver.Browser || 'Chrome'}`);
    console.log(`[INFO] 端口: ${CDP_PORT} | 当前标签页数: ${pageCount}`);
    console.log(`[INFO] Profile: ${PROFILE_DIR}`);
    console.log('[INFO] 无需重复启动，可直接供 fast-chrome-mcp 连接。');
    return;
  }

  const chromeExe = findChromePath();
  if (!chromeExe) {
    console.error('[ERROR] 未找到 Chrome 可执行文件，请设置环境变量 CHROME_PATH。');
    process.exitCode = 1;
    return;
  }

  console.log('[INFO] 正在启动独立隔离的调试 Chrome...');
  console.log(`       Chrome : ${chromeExe}`);
  console.log(`       Profile: ${PROFILE_DIR}`);
  console.log(`       Port   : ${CDP_PORT}`);

  await ensureChromeRunning();

  const ver = await fetch(`${CDP_BASE}/json/version`).then((r) => r.json()).catch(() => ({}));
  console.log(`[OK] 启动成功: ${ver.Browser || 'Chrome'} (CDP 端口 ${CDP_PORT} 已就绪)`);
  console.log('[INFO] 你可以在弹出的 Chrome 窗口中登录常用网站，登录态会自动保存。');
}

main().catch((err) => {
  console.error(`[ERROR] ${err?.message || err}`);
  process.exitCode = 1;
});
