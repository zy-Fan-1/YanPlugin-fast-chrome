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

  // Close parallel tabs created above so we leave the browser tidy
  const createdIds = manyRes.content[0].text
    .split('\n')
    .slice(1)
    .map((line) => line.match(/\]\s+([A-F0-9]{8})/i)?.[1])
    .filter(Boolean);
  for (const tid of createdIds) {
    await callTool('tabs', { a: 'close', id: tid }).catch(() => {});
  }

  console.log('\n7. Regression tests (mousedown-only loop, CDP drag, container scroll, eval IIFE):');
  const regHtml = `<!doctype html><html><head><title>FastChrome Regression</title><style>
    body { margin:0; height:1800px; font-family:sans-serif; }
    .target-dot { width:44px; height:44px; border-radius:99px; background:#0ea5e9; margin:16px; display:inline-flex; align-items:center; justify-content:center; color:#fff; }
    #drag-wrap { position:relative; width:420px; height:120px; margin:16px; }
    #drag-box { position:absolute; left:10px; top:20px; width:60px; height:60px; background:#6366f1; }
    #drop-zone { position:absolute; left:240px; top:10px; width:120px; height:90px; border:2px dashed #10b981; }
    #l4-list { width:260px; height:160px; overflow-y:auto; margin:16px; border:1px solid #94a3b8; }
    .row { height:60px; border-bottom:1px solid #e2e8f0; }
  </style></head><body>
    <div id="dot-cnt">0</div>
    <button class="target-dot" id="dot">1</button>
    <div id="drag-wrap"><div id="drag-box"></div><div id="drop-zone"></div></div>
    <div id="l4-list">${Array.from({ length: 20 }, (_, i) => `<div class="row" id="r${i + 1}">#${i + 1}</div>`).join('')}</div>
    <script>
      window.__mdCount = 0;
      document.getElementById('dot').addEventListener('mousedown', () => {
        window.__mdCount++;
        document.getElementById('dot-cnt').textContent = String(window.__mdCount);
        document.getElementById('dot').textContent = String(window.__mdCount + 1);
      });
      window.__dropped = false;
      const box = document.getElementById('drag-box');
      const zone = document.getElementById('drop-zone');
      let dragging = false, ox = 0, oy = 0;
      box.onmousedown = (e) => {
        dragging = true;
        const r = box.getBoundingClientRect();
        ox = e.clientX - r.left; oy = e.clientY - r.top;
      };
      window.onmousemove = (e) => {
        if (!dragging) return;
        const p = document.getElementById('drag-wrap').getBoundingClientRect();
        box.style.left = (e.clientX - p.left - ox) + 'px';
        box.style.top = (e.clientY - p.top - oy) + 'px';
      };
      window.onmouseup = () => {
        if (!dragging) return;
        dragging = false;
        const br = box.getBoundingClientRect();
        const zr = zone.getBoundingClientRect();
        const cx = br.left + br.width / 2, cy = br.top + br.height / 2;
        if (cx >= zr.left && cx <= zr.right && cy >= zr.top && cy <= zr.bottom) {
          window.__dropped = true;
          zone.textContent = 'DROPPED';
        }
      };
    </script>
  </body></html>`;
  const regUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(regHtml);
  const regBatch = await callTool('batch', {
    ops: [
      { a: 'nav', v: regUrl, ms: 80 },
      { a: 'loop', id: '.target-dot', times: 5, ms: 20 },
      { a: 'drag', id: '#drag-box', to: '#drop-zone', steps: 8, ms: 80 },
      { a: 'scroll', id: '#l4-list', v: 600 },
    ],
    snap: false,
  });
  console.log(regBatch.content[0].text);

  const iifeRes = await callTool('eval', {
    js: `(() => {
      const v = 75;
      const list = document.getElementById('l4-list');
      return {
        ok: true,
        v,
        mdCount: window.__mdCount,
        dropped: window.__dropped,
        listScrollTop: Math.round(list.scrollTop),
        winScrollY: Math.round(window.scrollY),
      };
    })();`,
  });
  const iifeText = iifeRes.content[0].text.split('\n').slice(1).join('\n').trim();
  const parsed = JSON.parse(iifeText);
  console.log('  eval IIFE result:', parsed);
  if (parsed.v !== 75) throw new Error(`Expected eval IIFE v=75, got ${parsed.v}`);
  if (parsed.mdCount !== 5) throw new Error(`Expected mousedown-only loop mdCount=5, got ${parsed.mdCount}`);
  if (parsed.dropped !== true) throw new Error(`Expected CDP drag dropped=true, got ${parsed.dropped}`);
  if (parsed.listScrollTop < 400 || parsed.winScrollY !== 0) {
    throw new Error(`Expected container scroll >=400 and winScrollY=0, got top=${parsed.listScrollTop}, winY=${parsed.winScrollY}`);
  }

  console.log('\nALL V3.0 SMOKE TESTS PASSED!');
} catch (err) {
  console.error('\nV3.0 SMOKE TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  child.kill();
}
