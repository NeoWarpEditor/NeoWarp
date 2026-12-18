const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const fsPromises = require('fs/promises');

// 手机预览：在局域网上开一个只读的 HTTP 服务，把当前项目导出成 sb3 发给手机，
// 手机端用 scaffolding（TurboWarp 的独立运行时）自己跑一份，不与编辑器内的舞台联动。
//
// - GET /?token=...             手机端播放页（响应里种下令牌 Cookie）
// - GET /scaffolding.js         运行时脚本，页面内相对请求，靠 Cookie 带令牌
// - GET /project.sb3            当前项目导出，靠 Cookie 带令牌
// - GET /api/info               项目标题，靠 Cookie 带令牌
//
// 所有路由都要求令牌（每次启动随机生成），否则同网段任意设备都能直接拖走工程源码。

const PLAYER_HTML = path.resolve(__dirname, '../src-renderer/mobile-preview/player.html');
const SCAFFOLDING_JS = path.resolve(
  __dirname,
  '../node_modules/@turbowarp/scaffolding/dist/scaffolding-with-music.js'
);

const DEFAULT_PORT = 8601;
const MAX_PORT_ATTEMPTS = 20;

/**
 * 判断 IPv4 地址是否属于私网 / 回环 / 链路本地范围。
 * @param {string} ip
 * @returns {boolean}
 */
const isPrivateIPv4 = (ip) => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 127 ||
    (a === 169 && b === 254)
  );
};

/**
 * 只允许局域网内的设备访问：公网来源或解析不出来的地址一律拒绝。
 * @param {string} address
 * @returns {boolean}
 */
const isPrivateAddress = (address) => {
  if (!address) return false;
  let ip = String(address).trim();
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) ip = ip.slice(0, zoneIndex);
  // 双栈监听时 IPv4 连接通常以 ::ffff:a.b.c.d 的形式出现
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip.includes(':')) {
    const lower = ip.toLowerCase();
    return (
      lower === '::1' ||
      /^f[cd][0-9a-f]{2}:/.test(lower) ||
      /^fe[89ab][0-9a-f]:/.test(lower)
    );
  }
  return isPrivateIPv4(ip);
};

/**
 * 局域网 IPv4 地址。优先返回常见的私有网段，避免选到虚拟网卡的地址。
 * @returns {string[]}
 */
const getLocalIPv4Addresses = () => {
  const preferred = [];
  const others = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      // 虚拟机 / 容器网卡通常不是用户手机所在的网段
      if (/^(?:VMware|VirtualBox|Hyper-V|vEthernet|docker|br-|veth)/i.test(name)) {
        others.push(iface.address);
      } else if (/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(iface.address)) {
        preferred.push(iface.address);
      } else {
        others.push(iface.address);
      }
    }
  }
  return [...preferred, ...others];
};

class MobilePreviewServer {
  /**
   * @param {object} options
   * @param {() => Promise<{name: string; data: ArrayBuffer}>} options.getProject
   * @param {() => string} [options.getTitle]
   */
  constructor ({getProject, getTitle}) {
    this.getProject = getProject;
    this.getTitle = getTitle || (() => '');
    this.server = null;
    this.port = null;
    this.addresses = [];
    /**
     * 访问令牌：手机扫码拿到的链接带 ?token=，页面内的相对子请求没法逐个塞查询串，
     * 由页面响应种下的 Cookie 携带。每次 start() 重新生成。
     * @type {string}
     */
    this.token = crypto.randomBytes(16).toString('hex');
    /** @type {Buffer | null} */
    this.scaffoldingCache = null;
    /** @type {Buffer | null} */
    this.scaffoldingGzipCache = null;
    this.projectTitle = '';
    /**
     * 导出项目会让编辑器渲染进程把整个项目序列化成 ArrayBuffer。
     * 手机端刷新或并发连接可能同时发起多个 /project.sb3 请求，导致渲染进程
     * 同时序列化多份大项目、内存峰值叠加（严重时会 OOM 崩溃）。
     * 这里用互斥锁串行化，同一时刻只允许一个导出在飞。
     * @type {Promise<{name: string; data: ArrayBuffer}> | null}
     */
    this.exportInFlight = null;
  }

  getURL () {
    if (!this.port) return null;
    const host = this.addresses[0] || '127.0.0.1';
    return `http://${host}:${this.port}/?token=${this.token}`;
  }

  getAllURLs () {
    if (!this.port) return [];
    return this.addresses.map(address => `http://${address}:${this.port}/?token=${this.token}`);
  }

  async start (preferredPort) {
    if (this.server) {
      return {success: true, port: this.port, url: this.getURL()};
    }

    // 每次开启服务都换新令牌，之前分享出去的链接和二维码随即失效
    this.token = crypto.randomBytes(16).toString('hex');
    this.addresses = getLocalIPv4Addresses();

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        console.error('[mobile-preview]', error);
        if (!res.headersSent) {
          res.writeHead(500, {'Content-Type': 'text/plain; charset=utf-8'});
        }
        res.end('内部错误');
      });
    });
    // 手机端只是短连接取一次项目，保持连接没有意义，且会拖慢关闭服务
    server.keepAliveTimeout = 5000;

    const basePort = Number(preferredPort) || DEFAULT_PORT;
    for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
      const port = basePort + attempt;
      const result = await new Promise((resolve) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          resolve({success: false, error: err});
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve({success: true});
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '0.0.0.0');
      });

      if (result.success) {
        this.server = server;
        this.port = port;
        return {success: true, port, url: this.getURL()};
      }
      if (result.error.code !== 'EADDRINUSE') {
        return {success: false, error: result.error.message};
      }
    }

    return {success: false, error: '找不到可用的端口，请关闭占用端口的程序后重试'};
  }

  /**
   * 串行化项目导出：同一时刻只允许一个导出在飞，后续并发请求复用同一个
   * 在途的 Promise。避免手机端刷新 / 并发连接触发多次完整序列化叠加内存峰值。
   * @returns {Promise<{name: string; data: ArrayBuffer}>}
   */
  exportProjectOnce () {
    if (this.exportInFlight) {
      return this.exportInFlight;
    }
    const promise = Promise.resolve()
      .then(() => this.getProject())
      .finally(() => {
        this.exportInFlight = null;
      });
    this.exportInFlight = promise;
    return promise;
  }

  async stop () {
    const server = this.server;
    this.server = null;
    this.port = null;
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      setTimeout(resolve, 1000);
    });
  }

  /**
   * 令牌校验：手机扫到的链接带 ?token=，页面内发出的相对子请求（scaffolding.js /
   * project.sb3 / api/info）没法逐个塞查询串，只带页面响应种下的 Cookie。
   * @param {URL} url
   * @param {http.IncomingMessage} req
   */
  checkToken (url, req) {
    if (url.searchParams.get('token') === this.token) return true;
    const cookie = (req && req.headers.cookie) || '';
    return cookie.split(';').some(part => part.trim() === `nw_preview_token=${this.token}`);
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async handleRequest (req, res) {
    const remoteAddress = req.socket && req.socket.remoteAddress;
    if (!isPrivateAddress(remoteAddress)) {
      res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('仅允许局域网内设备访问');
      return;
    }

    let requestUrl;
    try {
      requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch (e) {
      requestUrl = new URL('/', 'http://localhost');
    }
    const pathname = requestUrl.pathname;

    // 浏览器会自行请求 /favicon.ico，它不带令牌也不包含任何项目内容
    if (pathname !== '/favicon.ico' && !this.checkToken(requestUrl, req)) {
      res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('无访问权限，请扫描手机预览窗口中的二维码');
      return;
    }

    // 只读服务：除了取页面和项目之外什么都不做
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('不支持的请求方法');
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      // 页面内的资源请求都是相对 URL，用 Cookie 把令牌续给它们
      res.setHeader('Set-Cookie',
        `nw_preview_token=${this.token}; Path=/; HttpOnly; SameSite=Lax`);
      const html = await fsPromises.readFile(PLAYER_HTML);
      this.sendBuffer(req, res, html, 'text/html; charset=utf-8', {compress: true, cache: false});
      return;
    }

    if (pathname === '/scaffolding.js') {
      if (!this.scaffoldingCache) {
        this.scaffoldingCache = await fsPromises.readFile(SCAFFOLDING_JS);
      }
      this.sendBuffer(req, res, this.scaffoldingCache, 'text/javascript; charset=utf-8', {
        compress: true,
        cache: true,
        gzipCacheKey: 'scaffolding'
      });
      return;
    }

    if (pathname === '/project.sb3') {
      const project = await this.exportProjectOnce();
      this.projectTitle = project.name || this.projectTitle;
      const buffer = Buffer.from(project.data);
      // sb3 本身就是 zip，再压一次只是浪费 CPU
      this.sendBuffer(req, res, buffer, 'application/octet-stream', {compress: false, cache: false});
      return;
    }

    if (pathname === '/api/info') {
      const body = Buffer.from(JSON.stringify({
        title: this.getTitle() || this.projectTitle || '未命名项目'
      }), 'utf8');
      this.sendBuffer(req, res, body, 'application/json; charset=utf-8', {compress: false, cache: false});
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('未找到');
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {Buffer} buffer
   * @param {string} contentType
   */
  sendBuffer (req, res, buffer, contentType, {compress, cache, gzipCacheKey} = {}) {
    const headers = {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      // 播放页 URL 里带令牌，别让页面内加载的外部资源通过 Referer 把令牌带出去
      'Referrer-Policy': 'no-referrer'
    };
    headers['Cache-Control'] = cache ? 'public, max-age=3600' : 'no-store';

    let body = buffer;
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (compress && buffer.length > 1024 && /\bgzip\b/.test(acceptEncoding)) {
      if (gzipCacheKey === 'scaffolding' && this.scaffoldingGzipCache) {
        body = this.scaffoldingGzipCache;
      } else {
        body = zlib.gzipSync(buffer, {level: 6});
        if (gzipCacheKey === 'scaffolding') {
          this.scaffoldingGzipCache = body;
        }
      }
      headers['Content-Encoding'] = 'gzip';
    }

    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  }
}

module.exports = MobilePreviewServer;
module.exports.getLocalIPv4Addresses = getLocalIPv4Addresses;
module.exports.isPrivateAddress = isPrivateAddress;
