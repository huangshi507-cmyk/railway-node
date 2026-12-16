// Generic VLESS over WebSocket server for Render / Railway / Koyeb / any Node host.
// Env:
//   PORT     listen port (platform-injected; default 8080)
//   UUID     VLESS user UUID (required; set in platform env, never hardcode/commit)
//   WS_PATH  websocket path (default /ws)
// Routes: GET / and /healthz -> 200 "ok" (health check); WS /ws -> VLESS (TCP only, UDP rejected)
// Requires the `ws` package (see Dockerfile / render.yaml in this directory).
// TLS is terminated by the platform edge; clients connect wss://<domain>/ws on 443.
const http = require('http');
const net = require('net');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const UUID = (process.env.UUID || '').trim();
const WS_PATH = (process.env.WS_PATH || '/ws').trim() || '/ws';

function uuidToBytes(uuid) {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}
const UUID_BYTES = uuidToBytes(UUID);

// Parse a VLESS request header from buf.
// Returns { version, host, port, payload } on success,
// null when more bytes are needed (header split across WS messages),
// throws on a definitively invalid header.
function parseHeader(buf) {
  if (buf.length < 18) return null; // version(1)+uuid(16)+addonLen(1)
  const version = buf[0];
  if (!buf.subarray(1, 17).equals(UUID_BYTES)) throw new Error('uuid mismatch');
  let offset = 17;
  offset += 1 + buf[offset]; // addonLen + addons
  if (buf.length < offset + 4) return null; // cmd(1)+port(2)+addrType(1)
  const cmd = buf[offset++];
  if (cmd !== 1) throw new Error('only TCP supported'); // 1=TCP, 2=UDP
  const port = buf.readUInt16BE(offset); offset += 2;
  const addrType = buf[offset++];
  let host;
  if (addrType === 1) { // IPv4
    if (buf.length < offset + 4) return null;
    host = Array.from(buf.subarray(offset, offset + 4)).join('.');
    offset += 4;
  } else if (addrType === 2) { // domain
    if (buf.length < offset + 1) return null;
    const len = buf[offset++];
    if (buf.length < offset + len) return null;
    host = buf.subarray(offset, offset + len).toString('utf8');
    offset += len;
  } else if (addrType === 3) { // IPv6
    if (buf.length < offset + 16) return null;
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(offset + i * 2).toString(16));
    host = parts.join(':');
    offset += 16;
  } else {
    throw new Error('bad addr type');
  }
  if (!host || port === 0) throw new Error('bad target');
  return { version, host, port, payload: buf.subarray(offset) };
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch { pathname = req.url; }
  if (pathname === '/' || pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'ok');
  } else if (pathname === WS_PATH) {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('expected websocket');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch { socket.destroy(); return; }
  if (pathname !== WS_PATH) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  if (!UUID_BYTES) { ws.close(1011, 'UUID not configured'); return; }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let headerBuf = null; // accumulates until the VLESS header is complete
  let tcp = null;
  let tcpReady = false;
  const pending = []; // payload received before the TCP connection is up

  const cleanup = () => { if (tcp) { tcp.destroy(); tcp = null; } };

  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (tcp) {
      if (tcpReady && tcp.writable) {
        if (!tcp.write(buf)) ws.pause(); // backpressure; resumed on tcp drain
      } else {
        pending.push(buf);
      }
      return;
    }
    headerBuf = headerBuf ? Buffer.concat([headerBuf, buf]) : buf;
    if (headerBuf.length > 4096) { ws.close(1008, 'bad request'); return; }
    let parsed;
    try {
      parsed = parseHeader(headerBuf);
    } catch {
      ws.close(1008, 'bad request');
      return;
    }
    if (!parsed) return; // wait for the rest of the header
    headerBuf = null;
    const { version, host, port, payload } = parsed;

    tcp = net.connect({ host, port });
    tcp.setNoDelay(true);
    tcp.setTimeout(15000, () => { if (!tcpReady) { cleanup(); ws.close(1011, 'connect timeout'); } });
    tcp.on('connect', () => {
      tcpReady = true;
      tcp.setTimeout(0);
      if (ws.readyState === ws.OPEN) ws.send(Buffer.from([version, 0])); // VLESS response header
      if (payload.length) tcp.write(payload);
      for (const p of pending) tcp.write(p);
      pending.length = 0;
    });
    tcp.on('data', (chunk) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(chunk);
      if (ws.bufferedAmount > 4 * 1024 * 1024) {
        tcp.pause();
        const resume = setInterval(() => {
          if (ws.readyState !== ws.OPEN || ws.bufferedAmount < 1024 * 1024) {
            clearInterval(resume);
            if (tcp) tcp.resume();
          }
        }, 50);
      }
    });
    tcp.on('drain', () => { if (ws.readyState === ws.OPEN) ws.resume(); });
    tcp.on('error', () => ws.close());
    tcp.on('close', () => ws.close());
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

// Keepalive: drop dead peers so platform idle timeouts don't strand sockets.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, 30000);
heartbeat.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`listening on ${PORT}, path ${WS_PATH}, uuid configured: ${!!UUID_BYTES}`);
  if (!UUID_BYTES) console.error('WARNING: UUID env missing/invalid; /ws will reject all clients');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
