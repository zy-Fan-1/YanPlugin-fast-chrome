import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, 'server.mjs');

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
let nextId = 1;
const pending = new Map();

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(`[server stderr] ${d}`));

function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 25000);
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function callTool(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args });
  if (res.error) throw new Error(`RPC error: ${res.error.message}`);
  if (res.result?.isError) {
    throw new Error(`Tool ${name} error: ${res.result.content?.[0]?.text}`);
  }
  return res.result;
}

try {
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke-test-v3.0', version: '3.0.0' },
  });
  console.log('1. init:', init.result.serverInfo);

  const html = `<!doctype html><html><head><title>FastChrome v3.0</title></head><body>
    <h1>Fast Chrome v3.0 Decoupled Test</h1>
    <input id="name" placeholder="Your name" />
    <button id="inc" onclick="window.c=(window.c||0)+1;document.getElementById('cnt').innerText='COUNT:'+window.c">Next</button>
    <div id="cnt">COUNT:0</div>
  </body></html>`;
  const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);

  console.log('\n2. Single-turn batch with opt:true popup skip + local loop(until):');
  const batchRes = await callTool('batch', {
    ops: [
      { a: 'nav', v: dataUrl, ms: 80 },
      { a: 'click', id: 't:不存在的弹窗关闭', opt: true },
      { a: 'fill', id: 't:Your name', v: 'FastChrome-v3' },
      { a: 'loop', id: 't:Next', until: 'COUNT:3', times: 6, ms: 80 },
    ],
  });
  console.log(batchRes.content[0].text);

  console.log('\n3. Pre-baked cached observe (wait 120ms then read cache):');
  await new Promise((r) => setTimeout(r, 120));
  const obsRes = await callTool('observe', { mode: 'ui', vp: true });
  console.log('  ', obsRes.content[0].text.split('\n').slice(0, 4).join(' | '));

  console.log('\n4. shot with Set-of-Mark badges (mark: true):');
  const shotRes = await callTool('shot', { q: 55, mark: true });
  console.log('  ', shotRes.content.find((c) => c.type === 'text')?.text);

  console.log('\n5. Confirm Chrome page has NO floating capsule injected:');
  const hasCap = await callTool('eval', { js: 'Boolean(document.getElementById("__fc_hud_host")?.shadowRoot?.querySelector(".cap"))' });
  console.log('  hasLegacyPageCapsule =', hasCap.content[0].text.trim().split('\n').pop());

  console.log('\n6. tabs open_many (3 parallel tabs in 1 call):');
  const manyRes = await callTool('tabs', {
    a: 'open_many',
    urls: [
      'data:text/html,<title>P1</title>',
      'data:text/html,<title>P2</title>',
      'data:text/html,<title>P3</title>',
    ],
  });
  console.log(manyRes.content[0].text);

  console.log('\nALL V3.0 SMOKE TESTS PASSED!');
} catch (err) {
  console.error('\nV3.0 SMOKE TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  child.kill();
}
