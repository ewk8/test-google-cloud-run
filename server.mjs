import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  getDropPassword,
  verifyPassword,
  checkRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  createSessionToken,
  isAuthenticated,
  buildSessionCookie,
  buildClearCookie,
} from './lib/auth.mjs';
import { GoogleDriveStore } from './lib/drive-store.mjs';
import { LocalDevStore } from './lib/local-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOOLS_DIR = path.join(PUBLIC_DIR, 'tools');
const PORT = Number(process.env.PORT || 8080);
const MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB for text notes
const MAX_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per upload chunk (well below Cloud Run 32 MiB limit)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

function createStore() {
  const tokenSecret = getDropPassword() || 'unconfigured-dev-secret';
  if (process.env.STORAGE_MODE === 'local') {
    const dir = process.env.LOCAL_STORE_DIR || path.join(os.tmpdir(), 'good-tools-drop');
    return new LocalDevStore(dir, tokenSecret);
  }
  return new GoogleDriveStore({
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN,
    folderName: process.env.GOOGLE_DRIVE_FOLDER_NAME || 'good-tools',
    folderId: process.env.GOOGLE_DRIVE_FOLDER_ID,
    tokenSecret,
  });
}

const store = createStore();

function isHttpsRequest(req) {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') return proto.split(',')[0].trim() === 'https';
  return Boolean(req.socket.encrypted);
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtmlFile(res, filePath, cacheControl = 'no-cache') {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
}

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error(`Payload too large (max ${maxBytes} bytes)`), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 });
  }
}

function encodeContentDisposition(dispositionType, filename) {
  const cleanName = (filename || 'download').replace(/[\r\n"]/g, '_');
  const asciiFallback = cleanName.replace(/[^\x20-\x7E]/g, '_') || 'download';
  const encoded = encodeURIComponent(cleanName).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function serveStaticTools(req, res, pathname) {
  if (!fs.existsSync(path.join(TOOLS_DIR, 'index.html'))) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>IT-Tools</title></head>
      <body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 20px;line-height:1.6">
        <h2>IT-Tools 仅在 Docker 构建镜像中自动打包</h2>
        <p>当前是本地开发模式，未构建 <code>public/tools</code>。部署到 Cloud Run 后，<code>/tools/</code> 将自动提供完整的 IT-Tools 工具箱。</p>
        <p><a href="/">返回首页</a> · <a href="/drop">前往跨设备中转站</a></p>
      </body></html>`);
    return;
  }

  const subPath = pathname.slice('/tools'.length) || '/';
  const decoded = decodeURIComponent(subPath);
  const resolved = path.resolve(TOOLS_DIR, `.${decoded}`);

  if (!resolved.startsWith(TOOLS_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let targetFile = resolved;
  if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(targetFile, 'index.html');
  }

  // SPA fallback to /tools/index.html for Vue Router paths (only if no file extension)
  if (!fs.existsSync(targetFile)) {
    if (path.extname(decoded)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    targetFile = path.join(TOOLS_DIR, 'index.html');
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isImmutable = subPath.startsWith('/assets/');

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': isImmutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(targetFile).pipe(res);
}

async function handleDropApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;

  // Health / Auth status endpoint
  if (pathname === '/drop/api/status' && method === 'GET') {
    const passwordConfigured = Boolean(getDropPassword());
    const authed = passwordConfigured && isAuthenticated(req);
    const storage = store.getInfo();
    return sendJson(res, 200, {
      authenticated: authed,
      passwordConfigured,
      storage: authed ? storage : { configured: storage.configured, mode: storage.mode },
    });
  }

  // Login
  if (pathname === '/drop/api/login' && method === 'POST') {
    const expected = getDropPassword();
    if (!expected) {
      return sendJson(res, 503, { error: '服务端尚未配置 DROP_PASSWORD 环境变量' });
    }
    const ip = getClientIp(req);
    const rate = checkRateLimit(ip);
    if (!rate.allowed) {
      return sendJson(res, 429, { error: `尝试次数过多，请 ${rate.retryAfterSec} 秒后再试` });
    }

    const body = await readJsonBody(req);
    if (!verifyPassword(body.password, expected)) {
      recordLoginFailure(ip);
      return sendJson(res, 401, { error: '密码错误' });
    }

    clearLoginFailures(ip);
    const token = createSessionToken(expected);
    const cookie = buildSessionCookie(token, isHttpsRequest(req));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }

  // Logout
  if (pathname === '/drop/api/logout' && method === 'POST') {
    const cookie = buildClearCookie(isHttpsRequest(req));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }

  // Everything below requires valid password session
  if (!isAuthenticated(req)) {
    return sendJson(res, 401, { error: '请先输入访问密码' });
  }

  if (!store.isConfigured()) {
    const info = store.getInfo();
    return sendJson(res, 503, {
      error: `Google Drive 尚未配置完成，缺少环境变量: ${info.missing.join(', ')}`,
      missing: info.missing,
    });
  }

  // List items
  if (pathname === '/drop/api/items' && method === 'GET') {
    const items = await store.listItems(100);
    return sendJson(res, 200, { items, storage: store.getInfo() });
  }

  // Create text / link item
  if (pathname === '/drop/api/text' && method === 'POST') {
    const body = await readJsonBody(req);
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return sendJson(res, 400, { error: '内容不能为空' });
    }
    const item = await store.createTextItem(content);
    return sendJson(res, 201, { item });
  }

  // Initiate resumable file upload
  if (pathname === '/drop/api/upload/init' && method === 'POST') {
    const body = await readJsonBody(req);
    const size = Number(body.size);
    if (!body.name || !Number.isFinite(size) || size < 0) {
      return sendJson(res, 400, { error: '无效的文件元数据' });
    }
    const result = await store.initFileUpload({
      name: String(body.name),
      mimeType: String(body.mimeType || 'application/octet-stream'),
      size,
    });
    return sendJson(res, 200, result);
  }

  // Upload a single file chunk (<= 16 MiB per chunk, proxied to Google Drive resumable upload)
  if (pathname === '/drop/api/upload/chunk' && method === 'PUT') {
    const uploadToken = req.headers['x-upload-token'];
    const contentRange = req.headers['content-range'];
    if (typeof uploadToken !== 'string' || !uploadToken) {
      return sendJson(res, 400, { error: '缺少上传会话令牌' });
    }
    const chunkBuffer = await readBodyBuffer(req, MAX_CHUNK_BYTES);
    const result = await store.uploadFileChunk({
      uploadToken,
      chunkBuffer,
      contentRange: typeof contentRange === 'string' ? contentRange : undefined,
    });
    return sendJson(res, result.done ? 201 : 200, result);
  }

  // Backend-proxied file download & inline preview (NEVER redirects to Google Drive)
  const fileMatch = /^\/drop\/api\/files\/([^/]+)$/.exec(pathname);
  if (fileMatch && (method === 'GET' || method === 'HEAD')) {
    const fileId = decodeURIComponent(fileMatch[1]);
    const forceDownload = url.searchParams.get('download') === '1';
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;

    const streamRes = await store.openFileStream(fileId, rangeHeader);
    if (!streamRes) {
      return sendJson(res, 404, { error: '文件不存在或已删除' });
    }

    const { meta, status, contentLength, contentRange, body } = streamRes;
    const isSafeInline = !forceDownload && (
      (meta.mimeType || '').startsWith('image/') ||
      (meta.mimeType || '').startsWith('text/plain') ||
      meta.mimeType === 'application/pdf'
    );

    const headers = {
      'Content-Type': meta.mimeType || 'application/octet-stream',
      'Content-Disposition': encodeContentDisposition(isSafeInline ? 'inline' : 'attachment', meta.name),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };
    if (contentLength) headers['Content-Length'] = contentLength;
    if (contentRange) headers['Content-Range'] = contentRange;

    res.writeHead(status, headers);
    if (method === 'HEAD' || !body) {
      res.end();
      return;
    }

    const nodeReadable = Readable.fromWeb(body);
    nodeReadable.on('error', (err) => {
      console.error('Stream proxy error:', err);
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.on('close', () => {
      nodeReadable.destroy();
    });
    nodeReadable.pipe(res);
    return;
  }

  // Delete item
  const itemMatch = /^\/drop\/api\/items\/([^/]+)$/.exec(pathname);
  if (itemMatch && method === 'DELETE') {
    const fileId = decodeURIComponent(itemMatch[1]);
    const deleted = await store.deleteItem(fileId);
    if (!deleted) {
      return sendJson(res, 404, { error: '记录不存在或已删除' });
    }
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // Health check
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }

    // Portal Home
    if (pathname === '/' || pathname === '/index.html') {
      return sendHtmlFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }

    // Cross-device Drop Station API
    if (pathname.startsWith('/drop/api/')) {
      return await handleDropApi(req, res, url);
    }

    // Cross-device Drop Station UI
    if (pathname === '/drop' || pathname === '/drop/') {
      return sendHtmlFile(res, path.join(PUBLIC_DIR, 'drop.html'));
    }

    // IT-Tools subpath
    if (pathname === '/tools') {
      res.writeHead(301, { Location: '/tools/' });
      res.end();
      return;
    }
    if (pathname.startsWith('/tools/')) {
      return serveStaticTools(req, res, pathname);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      const code = err.statusCode || 500;
      sendJson(res, code, { error: err.message || 'Internal Server Error' });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const info = store.getInfo();
  console.log(`Good Tools server listening on http://0.0.0.0:${PORT}`);
  console.log(`Storage: ${info.mode} (folder: ${info.folderName}, configured: ${info.configured})`);
});
