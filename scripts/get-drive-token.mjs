#!/usr/bin/env node
/**
 * 一次性本地辅助脚本：获取 Google Drive OAuth 2.0 Refresh Token
 * 用法：
 *   node scripts/get-drive-token.mjs
 * 或通过环境变量传入：
 *   HTTPS_PROXY=http://127.0.0.1:10808 GOOGLE_CLIENT_ID=xxx GOOGLE_CLIENT_SECRET=yyy node scripts/get-drive-token.mjs
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const CALLBACK_PORT = Number(process.env.OAUTH_PORT || 53682);
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/callback`;
// 使用 drive 范围，这样既能复用你在 Google Drive 里手动建好的 good-tools 文件夹，也能由程序自动创建
const SCOPE = 'https://www.googleapis.com/auth/drive';

function postForm(targetUrl, formParams, proxyUrl) {
  const body = new URLSearchParams(formParams).toString();
  const target = new URL(targetUrl);
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': String(Buffer.byteLength(body)),
  };

  if (!proxyUrl) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: target.hostname,
          port: Number(target.port) || 443,
          path: target.pathname + target.search,
          method: 'POST',
          headers,
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('连接 oauth2.googleapis.com 超时，请配置 HTTP 代理')));
      req.on('error', reject);
      req.end(body);
    });
  }

  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const connectHeaders = { Host: `${target.hostname}:${target.port || 443}` };
    if (proxy.username || proxy.password) {
      const cred = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${cred}`;
    }

    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      headers: connectHeaders,
      timeout: 15000,
    });

    connectReq.on('connect', (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败 (HTTP ${proxyRes.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      const req = https.request(
        {
          hostname: target.hostname,
          port: Number(target.port) || 443,
          path: target.pathname + target.search,
          method: 'POST',
          createConnection: () => tlsSocket,
          headers,
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('通过代理请求 oauth2.googleapis.com 超时')));
      req.on('error', reject);
      req.end(body);
    });

    connectReq.on('timeout', () => connectReq.destroy(new Error(`连接代理 ${proxyUrl} 超时`)));
    connectReq.on('error', reject);
    connectReq.end();
  });
}

async function main() {
  const rl = readline.createInterface({ input, output });
  let clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  let clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  let proxyUrl = (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  ).trim();

  if (!clientId) {
    clientId = (await rl.question('请输入 GOOGLE_CLIENT_ID: ')).trim();
  }
  if (!clientSecret) {
    clientSecret = (await rl.question('请输入 GOOGLE_CLIENT_SECRET: ')).trim();
  }
  if (proxyUrl) {
    console.log(`已自动检测到代理: ${proxyUrl}`);
  } else {
    const inputProxy = (await rl.question('HTTP 代理地址（如 http://127.0.0.1:10808，直连直接回车）: ')).trim();
    if (inputProxy) {
      proxyUrl = /^https?:\/\//i.test(inputProxy) ? inputProxy : `http://${inputProxy}`;
    }
  }
  rl.close();

  if (!clientId || !clientSecret) {
    console.error('错误：GOOGLE_CLIENT_ID 和 GOOGLE_CLIENT_SECRET 均不能为空。');
    process.exit(1);
  }

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', SCOPE);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://localhost:${CALLBACK_PORT}`);
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const error = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');
    if (error || !code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h3>授权失败: ${error || '缺少 code'}</h3>`);
      server.close();
      process.exit(1);
    }

    try {
      const tokenRes = await postForm(
        'https://oauth2.googleapis.com/token',
        {
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: REDIRECT_URI,
          grant_type: 'authorization_code',
        },
        proxyUrl,
      );
      const data = JSON.parse(tokenRes.text || '{}');
      if (tokenRes.status < 200 || tokenRes.status >= 300 || !data.refresh_token) {
        throw new Error(`HTTP ${tokenRes.status}: ${tokenRes.text}`);
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h2>授权成功！可以关闭此标签页，回到终端查看 Refresh Token。</h2>');

      console.log('\n================ 授权成功 ================');
      console.log(`GOOGLE_CLIENT_ID=${clientId}`);
      console.log(`GOOGLE_CLIENT_SECRET=${clientSecret}`);
      console.log(`GOOGLE_REFRESH_TOKEN=${data.refresh_token}`);
      console.log('==========================================\n');
      console.log('可直接运行以下命令更新 Cloud Run 环境变量（请替换成你自己的密码）：\n');
      console.log(
        `gcloud run services update good-tools --region asia-east1 \\\n` +
        `  --set-env-vars "DROP_PASSWORD=你的访问密码,GOOGLE_DRIVE_FOLDER_NAME=good-tools,GOOGLE_CLIENT_ID=${clientId},GOOGLE_CLIENT_SECRET=${clientSecret},GOOGLE_REFRESH_TOKEN=${data.refresh_token}"\n`,
      );
      server.close();
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h3>换取 Token 失败: ${err.message}</h3>`);
      console.error('换取 Token 失败:', err);
      server.close();
      process.exit(1);
    }
  });

  server.listen(CALLBACK_PORT, '127.0.0.1', () => {
    console.log(`\n本地回调监听已启动: ${REDIRECT_URI}`);
    console.log('\n请复制下面的链接到浏览器打开并完成 Google 账号授权：\n');
    console.log(authUrl.toString());
    console.log('\n等待授权回调中...\n');
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
