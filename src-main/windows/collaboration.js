const AbstractWindow = require('./abstract');
const CollaborationServer = require('../collaboration-server');
const {ipcMain} = require('electron');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

// 认证为 PBKDF2 挑战-响应：密码不出本机，proof 绑定服务端一次性 nonce。
// 握手完成后的每条会话消息会附带基于派生会话密钥的 HMAC，阻止中间人注入。
// ws:// 没有传输层加密，录下握手的人仍可离线猜测弱口令，因此仍需强密码。
const AUTH_HEX_SALT = /^[0-9a-f]{32}$/i;
const AUTH_HEX_NONCE = /^[0-9a-f]{64}$/i;
const AUTH_HEX_PROOF = /^[0-9a-f]{64}$/i;

function computeAuthProof (password, challenge) {
  const nonceHex = typeof challenge.nonce === 'string' ? challenge.nonce : '';
  const saltHex = typeof challenge.salt === 'string' ? challenge.salt : '';
  const iterations = challenge.iterations;
  if (!AUTH_HEX_NONCE.test(nonceHex) || !AUTH_HEX_SALT.test(saltHex)) return null;
  // 不接受服务端任意下发的 KDF 参数与协议版本：固定为当前版本的值，避免恶意
  // 主机用低迭代弱化离线爆破，或用超高迭代卡住客户端主进程。
  if (challenge.version !== CollaborationServer.AUTH_PROTOCOL_VERSION) return null;
  if (iterations !== CollaborationServer.AUTH_KDF_ITERATIONS) return null;

  const key = crypto.pbkdf2Sync(
    String(password == null ? '' : password),
    Buffer.from(saltHex, 'hex'),
    iterations,
    32,
    'sha256'
  );
  const nonce = Buffer.from(nonceHex, 'hex');
  return {
    key,
    nonce,
    proof: crypto.createHmac('sha256', key).update(nonce).digest('hex')
  };
}

// 服务端返回的 proof 证明对端确实知道房间密码. 没有它，中间人可以只转发
// 握手而无需知道密码就冒充主机。
function verifyServerProof (authState, serverProof) {
  if (!authState || typeof serverProof !== 'string' || !AUTH_HEX_PROOF.test(serverProof)) return false;
  const expected = crypto.createHmac('sha256', authState.key).update(authState.nonce).update(':server').digest();
  const given = Buffer.from(serverProof, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// 优先常见私网段并过滤虚拟网卡，选出一个用于展示和绑定的局域网 IPv4。
// 服务端只绑定该地址，而不是监听所有网卡（避免公网/VPN 网卡意外暴露端口）。
function getPreferredLocalIPv4 () {
  const interfaces = os.networkInterfaces();
  const preferred = [];
  const others = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (/^(?:VMware|VirtualBox|Hyper-V|vEthernet|docker|br-|veth)/i.test(name)) {
        others.push(iface.address);
      } else if (/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(iface.address)) {
        preferred.push(iface.address);
      } else {
        others.push(iface.address);
      }
    }
  }
  return preferred[0] || others[0] || '127.0.0.1';
}

// Scan the local /24 subnets for collaboration hosts on the given port.
// The joining machine's own addresses (including loopback) are scanned too,
// so a room hosted on the same machine can be discovered, and rooms are
// deduplicated by their per-server ID: a single host answers on every
// interface it has, which would otherwise show up several times.
function discoverSessions (port) {
  return new Promise((resolve) => {
    const interfaces = os.networkInterfaces();
    const localIPs = [];
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          localIPs.push(iface.address);
        }
      }
    }

    // 排在前面的地址优先汇报：本机自测时房间会逐个绑定在
    // loopback 与自己的网卡 IP 上，任意一个都能连通
    const candidates = new Set();
    candidates.add('127.0.0.1');
    for (const ip of localIPs) candidates.add(ip);
    for (const ip of localIPs) {
      const parts = ip.split('.');
      if (parts.length === 4) {
        const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
        for (let i = 1; i < 255; i++) {
          candidates.add(`${prefix}.${i}`);
        }
      }
    }

    const results = [];
    const seen = new Set();
    const pushResult = (found) => {
      // 同一个房间的 id 相同（无论从哪个 IP 探到）；旧版主机没有 id,
      // 退回房间名+端口组合
      const key = `${found.id || ''}|${found.roomName}|${found.port}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(found);
    };
    const list = Array.from(candidates);
    if (list.length === 0) { resolve(results); return; }

    let remaining = list.length;
    const finishOne = () => {
      remaining--;
      if (remaining === 0) resolve(results);
    };

    for (const ip of list) {
      let settled = false;
      const req = http.get({
        hostname: ip,
        port: port,
        path: '/discover',
        timeout: 1000
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.ok) {
              pushResult({
                id: parsed.id,
                ip: ip,
                port: parsed.port || port,
                roomName: parsed.roomName,
                hostName: parsed.hostName,
                hostAvatar: parsed.hostAvatar,
                onlineCount: parsed.onlineCount
              });
            }
          } catch (e) {
            // not a collaboration server
          }
          finishOne();
        });
      });
      req.on('timeout', () => {
        if (settled) return;
        settled = true;
        try { req.destroy(); } catch (e) {}
        finishOne();
      });
      req.on('error', () => {
        if (settled) return;
        settled = true;
        finishOne();
      });
    }
  });
}

class CollaborationWindow extends AbstractWindow {
  constructor (editorWindow, mode) {
    super();

    this.editorWindow = editorWindow;
    this.mode = mode; // 'host' or 'join'
    // 主页「加入协作」打开的独立窗口：没有关联的编辑器，
    // 连接成功后才创建编辑器（见 attachDeferredEditor）
    this.standalone = !editorWindow && mode === 'join';
    // 编辑器渲染层就绪前，发往编辑器的 IPC 先排队（见 sendToEditor）
    this.editorReady = true;
    this.pendingEditorMessages = [];
    this.server = null;
    this.ws = null;
    this.joinUsername = null;
    this.joinPermissions = null;
    this.joinSessionKey = null;
    this.localIP = '';
    this.hostNickname = '主机';
    this.hostAvatar = '🏠';
    this.forceClose = false;
    this.pingInterval = null;
    this.lastPongTime = 0;

    this.window.on('page-title-updated', event => {
      event.preventDefault();
    });
    this.window.setTitle('协作');

    // Intercept close: hide window instead of destroying (collaboration continues)
    this.window.on('close', (event) => {
      if (!this.forceClose) {
        event.preventDefault();
        this.window.hide();
      }
    });

    // Only clean up when window is actually destroyed
    this.window.on('closed', () => {
      this.cleanup();
    });

    // --- IPC handlers ---

    this.ipc.handle('collab-get-mode', () => {
      return this.mode;
    });

    this.ipc.handle('collab-get-theme', () => this.requestEditorTheme());

    this.ipc.handle('collab-get-local-ip', () => {
      this.localIP = getPreferredLocalIPv4();
      return this.localIP;
    });

    this.ipc.handle('collab-discover-sessions', async (event, { port }) => {
      try {
        const results = await discoverSessions(port || 8080);
        return { success: true, sessions: results };
      } catch (e) {
        return { success: false, sessions: [], error: e.message };
      }
    });

    this.ipc.handle('collab-start-host', async (event, { password, port, permissions, nickname, avatar }) => {
      this.hostNickname = (nickname && String(nickname).trim()) || '主机';
      this.hostAvatar = (avatar && String(avatar)) || '🏠';
      // 只绑定展示给用户的那个局域网地址，不再监听所有网卡
      if (!this.localIP) this.localIP = getPreferredLocalIPv4();
      this.server = new CollaborationServer({
        password,
        port,
        permissions,
        hostName: this.hostNickname,
        hostAvatar: this.hostAvatar,
        host: this.localIP
      });

      this.server.onClientJoin = (username, avatar) => {
        const onlineCount = this.server.getTotalOnlineCount();
        this.sendToCollabWindow('collab-client-join', {
          username,
          avatar,
          onlineCount,
          members: this.server.getRoster()
        });
        this.sendToEditor('collaboration-state-changed', {
          isCollaborating: true,
          role: 'host',
          onlineCount,
          permissions: this.server.permissions
        });
      };

      this.server.onClientLeave = (username) => {
        const onlineCount = this.server.getTotalOnlineCount();
        this.sendToCollabWindow('collab-client-leave', {
          username,
          onlineCount,
          members: this.server.getRoster()
        });
        this.sendToEditor('collaboration-state-changed', {
          isCollaborating: true,
          role: 'host',
          onlineCount,
          permissions: this.server.permissions
        });
      };

      this.server.onChatMessage = (message) => {
        this.sendToCollabWindow('collab-chat-message', message);
      };

      // When a new client joins, request current project JSON from editor
      this.server.onProjectRequest = (username) => {
        // Request project JSON from editor renderer
        this.sendToEditor('collab-request-project-json', { targetUsername: username });
      };

      // When a participant sends a project update, forward to editor
      this.server.onProjectUpdate = (data) => {
        this.sendToEditor('collab-project-update', data);
      };

      // 服务端按语义权限拒绝了某次 project-update（它不会广播，也不会交给
      // 编辑器）。主机需要知道有人尝试了未授权操作。
      this.server.onProjectUpdateRejected = (username, decision) => {
        this.sendToCollabWindow('collab-permission-denied', {
          scope: 'host',
          username,
          message: `${username} 的项目更新被拒绝：${decision.message}`
        });
      };

      const result = await this.server.start();
      if (result.success) {
        this.sendToCollabWindow('collab-host-started', {
          success: true,
          onlineCount: 1,
          nickname: this.hostNickname,
          avatar: this.hostAvatar,
          members: this.server.getRoster()
        });
        this.sendToEditor('collaboration-state-changed', {
          isCollaborating: true,
          role: 'host',
          onlineCount: 1,
          permissions: this.server.permissions
        });
      } else {
        this.sendToCollabWindow('collab-host-started', { success: false, error: result.error });
        this.server = null;
      }
      return result;
    });

    this.ipc.handle('collab-end-host', async () => {
      if (this.server) {
        await this.server.end();
        this.server = null;
      }
      this.sendToEditor('collaboration-state-changed', {
        isCollaborating: false,
        role: null,
        onlineCount: 0
      });
      this.forceClose = true;
      if (this.window && !this.window.isDestroyed()) {
        this.window.close();
      }
      return { success: true };
    });

    this.ipc.handle('collab-join-connect', async (event, { ip, port, password, nickname, avatar }) => {
      const WebSocket = globalThis.WebSocket;
      if (!WebSocket) {
        this.sendToCollabWindow('collab-join-connected', { success: false, error: 'WebSocket 不可用' });
        return { success: false, error: 'WebSocket 不可用' };
      }

      this.joinNickname = (nickname && String(nickname).trim()) || '';
      this.joinAvatar = (avatar && String(avatar)) || '👤';

      return new Promise((resolve) => {
        let ws;
        try {
          ws = new WebSocket(`ws://${ip}:${port}`);
        } catch (e) {
          this.sendToCollabWindow('collab-join-connected', { success: false, error: '连接失败' });
          resolve({ success: false, error: '连接失败' });
          return;
        }

        let resolved = false;
        let authenticated = false;
        let authState = null;
        let sessionKey = null;

        const timeout = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            try { ws.close(); } catch (e) {}
            this.sendToCollabWindow('collab-join-connected', { success: false, error: '连接超时' });
            resolve({ success: false, error: '连接超时' });
          }
        }, 10000);

        ws.addEventListener('open', () => {
          // 只发送身份信息与协议版本，密码在收到 challenge 后才参与运算。
          try {
            ws.send(JSON.stringify({
              type: 'auth-init',
              version: CollaborationServer.AUTH_PROTOCOL_VERSION,
              nickname: this.joinNickname,
              avatar: this.joinAvatar
            }));
          } catch (e) {
            // ignore
          }
        });

        ws.addEventListener('message', (event) => {
          try {
            let message;
            try {
              const data = event.data;
              message = JSON.parse(typeof data === 'string' ? data : data.toString());
            } catch (e) {
              return;
            }
            if (message === null || typeof message !== 'object' || Array.isArray(message)) {
              return;
            }

            if (message.type === 'auth-challenge') {
              if (resolved || authenticated || authState) return;
              authState = computeAuthProof(password, message);
              if (!authState) {
                resolved = true;
                clearTimeout(timeout);
                try { ws.close(); } catch (e) {}
                this.sendToCollabWindow('collab-join-connected', { success: false, error: '认证协议不兼容，请升级 NeoWarp' });
                resolve({ success: false, error: '认证协议不兼容' });
                return;
              }
              sessionKey = CollaborationServer.deriveSessionKey(authState.key, authState.nonce);
              ws.send(JSON.stringify({
                type: 'auth',
                proof: authState.proof
              }));
              return;
            }

            if (message.type === 'auth-result') {
              if (resolved) return;
              resolved = true;
              clearTimeout(timeout);
              if (message.success) {
                // 必须同时具备本轮会话密钥且服务端证明校验通过，才算认证完成
                if (!sessionKey || !verifyServerProof(authState, message.serverProof)) {
                  try { ws.close(); } catch (e) {}
                  this.sendToCollabWindow('collab-join-connected', { success: false, error: '房间身份校验失败，请确认网络环境' });
                  resolve({ success: false, error: '房间身份校验失败' });
                  return;
                }
                authenticated = true;
                this.ws = ws;
                this.joinSessionKey = sessionKey;
                this.joinUsername = message.username;
                this.joinAvatar = message.avatar || this.joinAvatar;
                this.joinPermissions = message.permissions || null;
                // 主页「加入协作」：认证通过后才打开编辑器窗口
                if (this.standalone && !this.editorWindow) {
                  this.attachDeferredEditor();
                }
                this.sendToCollabWindow('collab-join-connected', {
                  success: true,
                  permissions: message.permissions,
                  username: message.username,
                  avatar: this.joinAvatar,
                  onlineCount: message.onlineCount,
                  hostName: message.hostName,
                  hostAvatar: message.hostAvatar,
                  members: message.members
                });
                this.sendToEditor('collaboration-state-changed', {
                  isCollaborating: true,
                  role: 'participant',
                  onlineCount: message.onlineCount,
                  permissions: message.permissions
                });
                this.startJoinHeartbeat();
                // Detect the host going away after the connection was
                // established (crash, network loss, host app killed)
                ws.addEventListener('close', () => {
                  if (this.ws === ws) {
                    this.stopJoinHeartbeat();
                    this.ws = null;
                    this.joinSessionKey = null;
                    this.sendToCollabWindow('collab-collaboration-ended', { reason: 'connection-lost' });
                    this.sendToEditor('collaboration-state-changed', {
                      isCollaborating: false,
                      role: null,
                      onlineCount: 0
                    });
                  }
                });
                resolve({ success: true });
              } else {
                // 认证失败：立即断开连接，不再处理该连接上的任何后续消息
                authenticated = false;
                sessionKey = null;
                try { ws.close(); } catch (e) {}
                this.sendToCollabWindow('collab-join-connected', {
                  success: false,
                  error: message.error || '认证失败'
                });
                resolve({ success: false, error: message.error });
              }
              return;
            }

            // 认证完成前（以及认证失败后）丢弃一切非认证消息：
            // 防止伪造/中间人服务器在不知道密码时推送 project-update 覆盖工程。
            if (!authenticated) return;
            // 握手后的每条消息都必须带有有效的会话密钥 MAC
            if (!CollaborationServer.verifyMessage(sessionKey, message)) return;

            if (message.type === 'chat') {
              this.sendToCollabWindow('collab-chat-message', message);
              return;
            }

            if (message.type === 'project-update') {
              // Forward project data to editor renderer to load into VM
              this.sendToEditor('collab-project-update', { project: message.project, from: message.from });
              return;
            }

            if (message.type === 'project-update-rejected') {
              // 主机（服务端）按语义权限拒绝了本机刚才发出的工程更新
              this.sendToCollabWindow('collab-permission-denied', {
                scope: 'self',
                message: message.message || '项目更新被主机拒绝'
              });
              return;
            }

            if (message.type === 'pong') {
              this.lastPongTime = Date.now();
              return;
            }

            if (message.type === 'member-joined') {
              this.sendToCollabWindow('collab-member-joined', message);
              this.sendToEditor('collaboration-state-changed', {
                isCollaborating: true,
                role: 'participant',
                onlineCount: message.onlineCount,
                permissions: this.joinPermissions
              });
              return;
            }

            if (message.type === 'member-left') {
              this.sendToCollabWindow('collab-member-left', message);
              this.sendToEditor('collaboration-state-changed', {
                isCollaborating: true,
                role: 'participant',
                onlineCount: message.onlineCount,
                permissions: this.joinPermissions
              });
              return;
            }

            if (message.type === 'collaboration-ended') {
              authenticated = false;
              sessionKey = null;
              this.stopJoinHeartbeat();
              this.sendToCollabWindow('collab-collaboration-ended', { reason: message.reason });
              this.sendToEditor('collaboration-state-changed', {
                isCollaborating: false,
                role: null,
                onlineCount: 0
              });
              this.ws = null;
              this.joinSessionKey = null;
              return;
            }
          } catch (error) {
            // 恶意房间发来的畸形消息只能被忽略，不能冒泡成主进程未捕获异常
            console.error('[collaboration] failed to handle join message:', error);
          }
        });

        ws.addEventListener('close', () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.sendToCollabWindow('collab-join-connected', { success: false, error: '连接已断开' });
            resolve({ success: false, error: '连接已断开' });
          }
        });

        ws.addEventListener('error', () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.sendToCollabWindow('collab-join-connected', { success: false, error: '连接失败，请检查 IP 和端口' });
            resolve({ success: false, error: '连接失败' });
          }
        });
      });
    });

    this.ipc.handle('collab-leave', async () => {
      this.stopJoinHeartbeat();
      if (this.ws) {
        try { this.ws.close(); } catch (e) {}
        this.ws = null;
      }
      this.joinSessionKey = null;
      this.sendToEditor('collaboration-state-changed', {
        isCollaborating: false,
        role: null,
        onlineCount: 0
      });
      this.forceClose = true;
      if (this.window && !this.window.isDestroyed()) {
        this.window.close();
      }
      return { success: true };
    });

    this.ipc.on('collab-send-chat', (event, { text }) => {
      if (this.mode === 'host' && this.server) {
        const timestamp = Date.now();
        const chatData = {
          type: 'chat',
          from: this.hostNickname,
          avatar: this.hostAvatar,
          text: String(text || ''),
          timestamp: timestamp
        };
        // Broadcast to all connected clients (isSelf: false for them)
        this.server.broadcast({ ...chatData, isSelf: false });
        // Show in host's own renderer (isSelf: true)
        this.sendToCollabWindow('collab-chat-message', { ...chatData, isSelf: true });
      } else if (this.mode === 'join' && this.ws) {
        this.sendSignedToHost({ type: 'chat', text: String(text || '') });
      }
    });

    // Host: editor sends project JSON to broadcast to a specific client or all.
    // Registered on the EDITOR window's frame IPC (see EditorWindow) because
    // per-frame IPC only receives messages sent from that same frame.
    this.ipc.handle('collab-close-window', () => {
      if (this.window && !this.window.isDestroyed()) {
        this.window.close();
      }
      return { success: true };
    });

    this.loadURL('tw-collaboration://./collaboration.html');
    this.show();
  }

  // Called by EditorWindow when the editor renderer exports project JSON
  handleProjectJSONFromEditor (project, targetUsername) {
    if (this.mode === 'host' && this.server) {
      this.server.broadcastProject(project, targetUsername);
    }
  }

  // Called by EditorWindow when a participant's editor broadcasts its project
  handleProjectUpdateFromEditor (project) {
    if (this.mode === 'join' && this.ws) {
      this.sendSignedToHost({ type: 'project-update', project });
    }
  }

  // 加入端发往主机的所有会话消息都必须带会话密钥 MAC
  sendSignedToHost (message) {
    if (!this.ws || !this.joinSessionKey) return false;
    try {
      this.ws.send(CollaborationServer.signMessage(this.joinSessionKey, message));
      return true;
    } catch (e) {
      return false;
    }
  }

  // Application-level liveness probing for the join connection: sends a ping
  // the server echoes back, so a silently lost network is noticed within ~70s.
  startJoinHeartbeat () {
    this.stopJoinHeartbeat();
    this.lastPongTime = Date.now();
    this.pingInterval = setInterval(() => {
      if (!this.ws) {
        this.stopJoinHeartbeat();
        return;
      }
      if (Date.now() - this.lastPongTime > 70000) {
        // Server stopped answering: force the close path so the UI resets
        try { this.ws.close(); } catch (e) {}
        return;
      }
      this.sendSignedToHost({ type: 'ping' });
    }, 25000);
  }

  stopJoinHeartbeat () {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  cleanup () {
    this.stopJoinHeartbeat();
    if (this.server) {
      this.sendToEditor('collaboration-state-changed', {
        isCollaborating: false,
        role: null,
        onlineCount: 0
      });
      this.server.end().then(() => {
        this.server = null;
      });
    }
    if (this.ws) {
      try { this.ws.close(); } catch (e) {}
      this.ws = null;
      this.joinSessionKey = null;
      this.sendToEditor('collaboration-state-changed', {
        isCollaborating: false,
        role: null,
        onlineCount: 0
      });
    }
  }

  sendToCollabWindow (channel, data) {
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(channel, data);
    }
  }

  sendToEditor (channel, data) {
    if (!this.editorWindow || !this.editorWindow.window || this.editorWindow.window.isDestroyed()) {
      return;
    }
    if (!this.editorReady) {
      // 编辑器渲染层尚未挂载（React 组件还没注册 IPC 监听），
      // 此时直接 send 会被丢弃；先排队，就绪后按原顺序补发
      this.pendingEditorMessages.push({ channel, data });
      return;
    }
    this.editorWindow.window.webContents.send(channel, data);
  }

  /**
   * 主页「加入协作」：连接成功后创建编辑器窗口并挂到本协作会话上。
   * 编辑器加载完成前收到的项目同步会在 sendToEditor 里排队。
   */
  attachDeferredEditor () {
    // Imported late due to circular dependencies
    const EditorWindow = require('./editor');
    this.editorWindow = new EditorWindow(null, false);
    this.markEditorPending();
  }

  /**
   * 标记关联的编辑器尚未就绪：探测到其渲染层挂载完成后补发排队的消息。
   * 用于刚从主页创建编辑器、马上又打开协作面板的场景。
   */
  markEditorPending () {
    if (!this.editorWindow || !this.editorWindow.window || this.editorWindow.window.isDestroyed()) {
      return;
    }
    this.editorReady = false;
    this.waitEditorReady().then(() => {
      // 探测超时也照常补发：最好情况是编辑器其实早已就绪，
      // 最坏情况与旧行为一致（消息被渲染层丢弃）
      this.editorReady = true;
      this.flushPendingEditorMessages();
    });
  }

  // 通过 request-theme → theme-response 往返判断编辑器 React 组件
  // 是否已挂载（协作的 IPC 监听与主题响应在同一个组件里注册）
  probeEditorReady () {
    return new Promise((resolve) => {
      const editorWindow = this.editorWindow;
      if (!editorWindow || !editorWindow.window || editorWindow.window.isDestroyed()) {
        resolve(false);
        return;
      }
      const requestId = `collab-ready-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      const handler = (event, data) => {
        if (data && data.requestId === requestId) {
          ipcMain.removeListener('theme-response', handler);
          clearTimeout(timeout);
          resolve(true);
        }
      };
      const timeout = setTimeout(() => {
        ipcMain.removeListener('theme-response', handler);
        resolve(false);
      }, 1500);
      ipcMain.on('theme-response', handler);
      editorWindow.window.webContents.send('request-theme', {requestId});
    });
  }

  waitEditorReady (maxMs = 30000) {
    return new Promise((resolve) => {
      const deadline = Date.now() + maxMs;
      const attempt = () => {
        if (!this.editorWindow || !this.editorWindow.window || this.editorWindow.window.isDestroyed()) {
          resolve(false);
          return;
        }
        this.probeEditorReady().then((ready) => {
          if (ready || Date.now() >= deadline) {
            resolve(ready);
            return;
          }
          setTimeout(attempt, 400);
        });
      };
      attempt();
    });
  }

  flushPendingEditorMessages () {
    if (!this.pendingEditorMessages.length) {
      return;
    }
    const pending = this.pendingEditorMessages;
    this.pendingEditorMessages = [];
    for (const {channel, data} of pending) {
      if (this.editorWindow && this.editorWindow.window && !this.editorWindow.window.isDestroyed()) {
        this.editorWindow.window.webContents.send(channel, data);
      }
    }
  }

  // Ask the editor renderer which theme it is currently using, so the
  // collaboration window opens in light/dark to match it.
  requestEditorTheme () {
    const editorWindow = this.editorWindow;
    if (!editorWindow || !editorWindow.window || editorWindow.window.isDestroyed()) {
      // 没有关联的编辑器（如主页「加入协作」）：退回全局/系统主题
      const {getEffectiveTheme} = require('../effective-theme');
      return getEffectiveTheme().catch(() => 'light');
    }
    return new Promise((resolve) => {
      const requestId = `collaboration-${Date.now()}`;
      const handler = (event, data) => {
        if (data && data.requestId === requestId) {
          ipcMain.removeListener('theme-response', handler);
          clearTimeout(timeout);
          resolve(data.theme || 'light');
        }
      };
      const timeout = setTimeout(() => {
        ipcMain.removeListener('theme-response', handler);
        resolve('light');
      }, 3000);
      ipcMain.on('theme-response', handler);
      editorWindow.window.webContents.send('request-theme', {requestId});
    });
  }

  getDimensions () {
    return {
      width: 460,
      height: 720
    };
  }

  getPreload () {
    return 'collaboration';
  }

  handlePermissionCheck (permisson, details) {
    // 页面里的复制地址按钮走 navigator.clipboard，默认权限策略会全部拒绝
    return permisson === 'clipboard-sanitized-write' || super.handlePermissionCheck(permisson, details);
  }

  async handlePermissionRequest (permisson, details) {
    return permisson === 'clipboard-sanitized-write' || super.handlePermissionRequest(permisson, details);
  }

  isPopup () {
    return true;
  }

  getBackgroundColor () {
    return '#f2f2f7';
  }

  static showHost (editorWindow) {
    const existing = AbstractWindow.getWindowsByClass(CollaborationWindow);
    if (existing.length) {
      const win = existing[0];
      // If already hosting, just show the window
      if (win.mode === 'host' && win.server) {
        win.show();
        return win;
      }
      // Otherwise force close and create new
      win.forceClose = true;
      win.window.close();
    }
    return new CollaborationWindow(editorWindow, 'host');
  }

  static showJoin (editorWindow) {
    const existing = AbstractWindow.getWindowsByClass(CollaborationWindow);
    if (existing.length) {
      const win = existing[0];
      // If already joined, just show the window
      if (win.mode === 'join' && win.ws) {
        win.show();
        return win;
      }
      // Otherwise force close and create new
      win.forceClose = true;
      win.window.close();
    }
    return new CollaborationWindow(editorWindow, 'join');
  }

  /**
   * 主页「加入协作」：弹出加入表单（局域网搜索 + 手动填写），
   * 连接成功后才打开编辑器窗口。不关联已有编辑器。
   */
  static showJoinFromHome () {
    const existing = AbstractWindow.getWindowsByClass(CollaborationWindow);
    if (existing.length) {
      const win = existing[0];
      // 已有活跃会话（主持中或已加入）：直接展示，避免误关他人会话
      if (win.ws || win.server) {
        win.show();
        return win;
      }
      // 已有未连接的加入表单窗口：复用
      if (win.mode === 'join') {
        win.show();
        return win;
      }
      // 未连接的发起表单：关掉后换成本次加入
      win.forceClose = true;
      win.window.close();
    }
    return new CollaborationWindow(null, 'join');
  }

  static focusChat (editorWindow) {
    const existing = AbstractWindow.getWindowsByClass(CollaborationWindow);
    if (existing.length) {
      const win = existing[0];
      win.show();
      if (win.window && !win.window.isDestroyed()) {
        win.window.webContents.send('collab-focus-chat');
      }
      return win;
    }
    return null;
  }
}

module.exports = CollaborationWindow;
