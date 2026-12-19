// Lightweight fire-and-forget reporter to the standalone Fast Chrome Bridge Daemon (127.0.0.1:19222).
// Never blocks MCP tools, never binds a port, safe for concurrent multi-session MCP instances.

export const BRIDGE_PORT = Number(process.env.FAST_CHROME_BRIDGE_PORT || 19222);
export const BRIDGE_URL = `http://127.0.0.1:${BRIDGE_PORT}`;

function postEvent(payload) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    fetch(`${BRIDGE_URL}/mcp-event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  } catch {
    // Ignore when bridge daemon is not running
  }
}

export function reportMcpBusy(text) {
  postEvent({ type: 'busy', text: String(text || '').slice(0, 60), ts: Date.now() });
}

export function reportMcpDone(text = '完成') {
  postEvent({ type: 'done', text: String(text || '').slice(0, 40), ts: Date.now() });
}

export function reportMcpTabChange() {
  postEvent({ type: 'tab', ts: Date.now() });
}
