// VLESS over WebSocket 节点 + 订阅生成
// 环境变量：
//   PORT      监听端口（Railway 自动注入，默认 8080）
//   UUID      VLESS 用户 UUID（必填，部署时在 Railway 环境变量里填，不要写进代码）
//   US_DOMAIN 美国节点公开域名（不带 https://，部署后填）
//   SG_DOMAIN 新加坡节点公开域名（不带 https://，部署后填）
const http = require('http');
const net = require('net');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const UUID = (process.env.UUID || '').trim();
const US_DOMAIN = (process.env.US_DOMAIN || 'us.example.com').trim();
const SG_DOMAIN = (process.env.SG_DOMAIN || 'sg.example.com').trim();

function uuidToBytes(uuid) {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}
const UUID_BYTES = uuidToBytes(UUID);

function vlessLink(domain, remark) {
  const params = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    type: 'ws',
    host: domain,
    path: '/ws',
    sni: domain,
  });
  return `vless://${UUID}@${domain}:443?${params.toString()}#${encodeURIComponent(remark)}`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
  } else if (url.pathname === '/sub') {
    const links = [
      vlessLink(US_DOMAIN, '美国加利福尼亚机房'),
      vlessLink(SG_DOMAIN, '新加坡机房'),
    ].join('\n');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(Buffer.from(links, 'utf8').toString('base64'));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  if (!UUID_BYTES) {
    ws.close(1011, 'UUID not configured');
    return;
  }
  let headerParsed = false;
  let tcp = null;
  const pending = [];

  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (headerParsed) {
      if (tcp && tcp.writable) tcp.write(buf);
      else pending.push(buf);
      return;
    }
    // VLESS 请求头：version(1) + uuid(16) + addonLen(1) + addons + cmd(1) + port(2) + addrType(1) + addr
    try {
      if (buf.length < 18) throw new Error('too short');
      const version = buf[0];
      const clientUuid = buf.subarray(1, 17);
      if (!clientUuid.equals(UUID_BYTES)) throw new Error('uuid mismatch');
      let offset = 17;
      const addonLen = buf[offset++];
      offset += addonLen;
      const cmd = buf[offset++];
      if (cmd !== 1) throw new Error('only TCP supported'); // 1=TCP, 2=UDP（不支持）
      const port = buf.readUInt16BE(offset); offset += 2;
      const addrType = buf[offset++];
      let host;
      if (addrType === 1) { // IPv4
        host = Array.from(buf.subarray(offset, offset + 4)).join('.');
        offset += 4;
      } else if (addrType === 2) { // 域名
        const len = buf[offset++];
        host = buf.subarray(offset, offset + len).toString('utf8');
        offset += len;
      } else if (addrType === 3) { // IPv6
        const parts = [];
        for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(offset + i * 2).toString(16));
        host = parts.join(':');
        offset += 16;
      } else {
        throw new Error('bad addr type');
      }
      const payload = buf.subarray(offset);
      headerParsed = true;

      tcp = net.connect(port, host, () => {
        // VLESS 响应头：version + addonLen(0)
        ws.send(Buffer.from([version, 0]));
        if (payload.length) tcp.write(payload);
        for (const p of pending) tcp.write(p);
        pending.length = 0;
      });
      tcp.on('data', (chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(chunk);
      });
      tcp.on('error', () => ws.close());
      tcp.on('close', () => ws.close());
    } catch (e) {
      ws.close(1008, 'bad request');
    }
  });

  ws.on('close', () => { if (tcp) tcp.destroy(); });
  ws.on('error', () => { if (tcp) tcp.destroy(); });
});

server.listen(PORT, () => {
  console.log(`listening on ${PORT}, uuid configured: ${!!UUID_BYTES}`);
});
