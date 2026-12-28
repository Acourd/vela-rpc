/**
 * Acourd RPC — Micro-Daemon HTTP Server
 * Local loopback HTTP server (127.0.0.1:19452) maintaining persistent Discord RPC
 * while serving ephemeral (< 15ms) POST events from CLI hooks and extension sidecars.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAEMON_CONFIG, DEFAULT_CLIENT_ID, KNOWN_CLIENT_IDS } from './constants.js';
import { DiscordIPC } from './discord-ipc.js';
import { StateEngine } from './state-engine.js';
import { ConfigManager, PRESETS } from './templates.js';
import { resolveHarness } from './harnesses.js';
import { detectDynamicModel } from './model-detector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class AcourdDaemon extends EventEmitter {
  constructor(options = {}) {
    super();
    this.port = options.port || DAEMON_CONFIG.DEFAULT_PORT;
    this.host = options.host || DAEMON_CONFIG.DEFAULT_HOST;
    this.clientId = options.clientId || DEFAULT_CLIENT_ID;
    this.explicitClientId = Boolean(options.clientId || options.customIpcPath);
    this.customIpcPath = options.customIpcPath || null;
    this.debounceMs = options.debounceMs;
    this.stealthMode = options.stealthMode || false;
    this.pidFile = options.pidFile !== undefined ? options.pidFile : null;
    this.configPath = options.configPath !== undefined
      ? options.configPath
      : (this.pidFile === false ? false : undefined);

    this.server = null;
    this.ipc = null;
    this.configManager = null;
    this.stateEngine = null;
    this.reconnectTimer = null;
    this.staleWatchdogTimer = null;
    this.staleTimeoutMs = options.staleTimeoutMs ?? (5 * 60 * 1000);
    this.lastActivityEventAt = 0;
    this.sessions = new Map(); // sessionKey -> { source, lastSeenAt }
    this.isShuttingDown = false;
    this.activeLease = null;
    this.startTime = Date.now();
  }

  /**
   * Starts both the HTTP server and Discord IPC connection.
   */
  async start() {
    this.configManager = new ConfigManager({ configPath: this.configPath });
    this.stateEngine = new StateEngine({
      debounceMs: this.debounceMs,
      stealthMode: this.stealthMode,
      config: this.configManager.getEffective(),
    });

    this.ipc = new DiscordIPC({
      clientId: this.clientId,
      customPath: this.customIpcPath,
    });

    // Pipe state engine emissions into Discord IPC (only if ready)
    this.stateEngine.on('activity', (activity) => {
      if (this.ipc && this.ipc.ready) {
        try {
          this.ipc.setActivity(activity);
        } catch (err) {
          // If IPC fails to write, schedule reconnect
          this._scheduleReconnect();
        }
      }
    });

    this._setupIpcEvents();
    await this._startHttpServer();
    this._writePidFile();
    this._startStaleWatchdog();

    // Connect to Discord (non-blocking for HTTP daemon start)
    this._connectIpc().catch(() => {
      this._scheduleReconnect();
    });

    return {
      port: this.port,
      host: this.host,
      pid: process.pid,
    };
  }

  _setupIpcEvents() {
    this.ipc.on('connect', (evt) => {
      this._clearReconnect();
    });

    this.ipc.on('ready', () => {
      // If we have an active or pending activity, send it now
      if (this.stateEngine && this.stateEngine.activeActivity && this.ipc && this.ipc.connected && this.ipc.ready) {
        try {
          this.ipc.setActivity(this.stateEngine.activeActivity);
        } catch (_) {}
      }
    });

    this.ipc.on('close', () => {
      if (!this.isShuttingDown) {
        this._scheduleReconnect();
      }
    });

    this.ipc.on('error', () => {
      if (!this.isShuttingDown) {
        this._scheduleReconnect();
      }
    });
  }

  async _connectIpc() {
    try {
      await this.ipc.connect();
    } catch (err) {
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.isShuttingDown) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.ipc && !this.ipc.connected && !this.isShuttingDown) {
        await this._connectIpc();
      }
    }, 5000);
  }

  _resolveClientId(harness, source, payload = {}) {
    const isValidClientId = (v) => typeof v === 'string' && v.trim().length > 0 && /^\d{10,25}$/.test(v.trim());
    const configuredIds = this.configManager?.getEffective()?.clientIds || {};
    const aliasKey = harness.id === 'claude-code'
      ? 'claude'
      : (harness.id.startsWith('antigravity') ? 'antigravity' : null);

    const candidates = [
      payload.clientId,
      configuredIds[harness.id],
      configuredIds[source],
      aliasKey ? configuredIds[aliasKey] : null,
    ];
    for (const c of candidates) {
      if (isValidClientId(c)) return c.trim();
    }

    return (source === 'claude' || harness.id === 'claude-code')
      ? KNOWN_CLIENT_IDS.CLAUDE_CODE
      : (process.env.DISCORD_CLIENT_ID || harness.defaultClientId);
  }

  _syncIpcClientId(targetClientId) {
    const needsClientSwitch = !this.explicitClientId && this.ipc && this.ipc.clientId !== targetClientId;
    if (needsClientSwitch) {
      this.ipc.clientId = targetClientId;
      if (this.ipc.connected) {
        this.ipc.disconnect();
      }
      this._connectIpc().catch(() => {});
    }
    return needsClientSwitch;
  }

  _clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _startStaleWatchdog() {
    if (this.staleWatchdogTimer || !this.staleTimeoutMs || this.staleTimeoutMs <= 0) return;
    const intervalMs = Math.min(30_000, Math.max(5_000, Math.floor(this.staleTimeoutMs / 4)));
    this.staleWatchdogTimer = setInterval(() => {
      const now = Date.now();
      // Prune expired sessions
      for (const [key, sess] of this.sessions.entries()) {
        if (now - sess.lastSeenAt > this.staleTimeoutMs) {
          this.sessions.delete(key);
        }
      }
      // Clear ghost presence if no events received within staleTimeoutMs
      if (this.lastActivityEventAt > 0 && this.stateEngine?.activeActivity && (now - this.lastActivityEventAt) > this.staleTimeoutMs) {
        if (this.ipc && this.ipc.ready) {
          try { this.ipc.clearActivity(); } catch (_) {}
        }
        this.stateEngine.clear();
        this.activeLease = null;
        this.lastActivityEventAt = 0;
      }
    }, intervalMs);
    this.staleWatchdogTimer.unref?.();
  }

  _stopStaleWatchdog() {
    if (this.staleWatchdogTimer) {
      clearInterval(this.staleWatchdogTimer);
      this.staleWatchdogTimer = null;
    }
  }

  _startHttpServer() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleHttpRequest(req, res);
      });

      this.server.once('error', (err) => {
        reject(err);
      });

      this.server.listen(this.port, this.host, () => {
        resolve();
      });
    });
  }

  _handleHttpRequest(req, res) {
    // Only accept local connections
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: loopback only' }));
      return;
    }

    // Block DNS rebinding: only accept well-formed loopback Host headers
    const hostHeader = String(req.headers.host || '').trim().toLowerCase();
    let hostNoPort = '';
    if (hostHeader) {
      if (hostHeader.startsWith('[')) {
        const closeIdx = hostHeader.indexOf(']');
        if (closeIdx === -1) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden: malformed Host header' }));
          return;
        }
        hostNoPort = hostHeader.slice(0, closeIdx + 1);
      } else {
        hostNoPort = hostHeader.split(':')[0];
      }
      if (hostNoPort !== '127.0.0.1' && hostNoPort !== 'localhost' && hostNoPort !== '[::1]') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: loopback host only' }));
        return;
      }
    }

    // Allow only explicit loopback origins (reject Origin: null to prevent sandboxed iframe / data: CSRF)
    const origin = req.headers.origin;
    const isAllowedOrigin = (orig) => {
      if (!orig || orig === 'null') return false;
      try {
        const u = new URL(orig);
        return (u.protocol === 'http:' || u.protocol === 'https:')
          && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
      } catch (_) {
        return false;
      }
    };
    if (origin) {
      if (!isAllowedOrigin(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: untrusted origin' }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname;
    try {
      const parsedUrl = new URL(req.url, `http://${this.host}:${this.port}`);
      pathname = parsedUrl.pathname;
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }

    if (req.method === 'GET' && (pathname === '/status' || pathname === '/health')) {
      const status = {
        ok: true,
        service: 'acourd-rpc',
        pid: process.pid,
        uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
        ipc: {
          connected: Boolean(this.ipc && this.ipc.connected),
          ready: Boolean(this.ipc && this.ipc.ready),
          pipePath: this.ipc ? this.ipc.currentPath : null,
        },
        state: this.stateEngine ? this.stateEngine.currentState : 'unknown',
        config: this.configManager ? this.configManager.getEffective() : null,
        activity: this.stateEngine ? this.stateEngine.activeActivity : null,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status));
      return;
    }

    if (req.method === 'GET' && pathname === '/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        config: this.configManager.getEffective(),
        presets: PRESETS,
      }));
      return;
    }

    if (req.method === 'POST' && pathname === '/config') {
      this._parseJsonBody(req, res, (patch) => {
        try {
          const effective = this.configManager.update(patch);
          const dispatchRes = this.stateEngine.setConfig(effective, true);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            config: effective,
            activity: this.stateEngine.activeActivity,
            dispatched: Boolean(dispatchRes && dispatchRes.sent),
          }));
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid configuration payload' }));
          }
        }
      });
      return;
    }

    if (req.method === 'POST' && (pathname === '/event' || pathname === '/activity')) {
      this._parseJsonBody(req, res, async (payload) => {
        try {
        // Drop legacy pre-restart sidecar frames ("Active in Antigravity 2.0" / project "rpc")
        if (payload.details === 'Active in Antigravity 2.0' && payload.project === 'rpc') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ignored: 'legacy_sidecar' }));
          return;
        }

        const harness = resolveHarness(payload);
        const source = payload.source || harness.id || 'antigravity';
        const canonicalSource = harness.id || source;
        const now = Date.now();
        this.lastActivityEventAt = now;

        const candidateSid = payload.sessionId ?? payload.session_id ?? null;
        const rawSessionId = (typeof candidateSid === 'string' || typeof candidateSid === 'number')
          ? String(candidateSid).trim() || null
          : null;
        const sessionKey = rawSessionId ? `${canonicalSource}:${rawSessionId}` : canonicalSource;
        const normalizedEventState = String(payload.state || payload.cognitiveState || 'idle').toLowerCase();
        const isIdleEvent = normalizedEventState === 'idle';

        // Migrate anonymous session entry when an identified session for the same harness arrives
        if (rawSessionId && this.sessions.has(canonicalSource)) {
          this.sessions.delete(canonicalSource);
          if (this.activeLease && this.activeLease.sessionKey === canonicalSource) {
            this.activeLease = null;
          }
        }

        // Enrich with canonical harness + dynamic model detection (preserve explicit null)
        const dynamicModel = payload.model !== undefined
          ? payload.model
          : detectDynamicModel(harness.id, payload);
        const enrichedPayload = {
          ...payload,
          harness: harness.id,
          source: canonicalSource,
          ...(rawSessionId ? { sessionId: rawSessionId } : {}),
          model: dynamicModel ?? null,
        };

        // Prune expired sessions before any promotion or lease decision
        if (this.staleTimeoutMs > 0) {
          for (const [k, sess] of this.sessions.entries()) {
            if ((now - sess.lastSeenAt) > this.staleTimeoutMs) {
              this.sessions.delete(k);
              if (this.activeLease && this.activeLease.sessionKey === k) {
                this.activeLease = null;
              }
            }
          }
        }

        // Rule 1: Session release / teardown with deterministic failover or clean clear
        if (payload.releaseLease) {
          this.sessions.delete(sessionKey);
          const wasActiveOwner = Boolean(this.activeLease && this.activeLease.sessionKey === sessionKey);

          if (!wasActiveOwner && this.activeLease && now < this.activeLease.expiresAt && this.sessions.has(this.activeLease.sessionKey)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, released: true, keptActiveSession: this.activeLease.sessionKey }));
            return;
          }

          // Promote most recent live remaining session (preferring active non-idle over idle)
          const remaining = [...this.sessions.values()].sort((a, b) => {
            if (a.active !== b.active) return a.active ? -1 : 1;
            return b.lastSeenAt - a.lastSeenAt;
          });

          if (remaining.length > 0) {
            const winner = remaining[0];
            this.activeLease = winner.active
              ? { sessionKey: winner.sessionKey, source: winner.source, expiresAt: now + 90_000 }
              : null;
            const winnerHarness = resolveHarness(winner.payload);
            const winnerClientId = this._resolveClientId(winnerHarness, winner.source, winner.payload);
            const needsFailoverSwitch = !this.explicitClientId && this.ipc && this.ipc.clientId !== winnerClientId;
            if (needsFailoverSwitch) {
              this.ipc.clientId = winnerClientId;
              if (this.ipc.connected) {
                this.ipc.disconnect();
              }
            }
            const failoverResult = this.stateEngine.processEvent({ ...winner.payload, forceImmediate: true });
            if (needsFailoverSwitch) {
              this._connectIpc().catch(() => {});
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, released: true, promotedSession: winner.sessionKey, ...failoverResult }));
            return;
          }

          // No live sessions remain: clear active presence cleanly (zero ghost/wrong activity)
          this.activeLease = null;
          if (this.ipc && this.ipc.ready) {
            try { this.ipc.clearActivity(); } catch (_) {}
          }
          if (this.stateEngine) {
            this.stateEngine.clear();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, released: true, cleared: true }));
          return;
        }

        // Track live session state (bounded to prevent unbounded growth from unique session floods)
        this.sessions.set(sessionKey, {
          sessionKey,
          source,
          active: !isIdleEvent,
          payload: enrichedPayload,
          lastSeenAt: now,
        });
        const MAX_TRACKED_SESSIONS = 100;
        if (this.sessions.size > MAX_TRACKED_SESSIONS) {
          const sortedKeys = [...this.sessions.values()]
            .filter((s) => !this.activeLease || s.sessionKey !== this.activeLease.sessionKey)
            .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
          while (this.sessions.size > MAX_TRACKED_SESSIONS && sortedKeys.length > 0) {
            this.sessions.delete(sortedKeys.shift().sessionKey);
          }
        }

        // Rule 2: Never let an idle session displace another live active session holding a valid lease
        if (
          isIdleEvent &&
          this.activeLease &&
          this.activeLease.sessionKey !== sessionKey &&
          now < this.activeLease.expiresAt &&
          this.sessions.has(this.activeLease.sessionKey)
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            deferred: true,
            activeSource: this.activeLease.source,
            activeSessionKey: this.activeLease.sessionKey,
          }));
          return;
        }

        if (!isIdleEvent) {
          this.activeLease = { sessionKey, source, expiresAt: now + 90_000 };
        } else if (this.activeLease && this.activeLease.sessionKey === sessionKey) {
          this.activeLease = null;
        }

        const targetClientId = this._resolveClientId(harness, source, payload);
        const needsClientSwitch = !this.explicitClientId && this.ipc && this.ipc.clientId !== targetClientId;

        // Process event first so stateEngine.activeActivity is ready when the new IPC handshake finishes
        const result = this.stateEngine.processEvent(
          needsClientSwitch ? { ...enrichedPayload, forceImmediate: true } : enrichedPayload
        );

        if (needsClientSwitch) {
          this._syncIpcClientId(targetClientId);
        }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid event payload' }));
          }
        }
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/clear') {
      this.sessions.clear();
      this.activeLease = null;
      if (this.ipc && this.ipc.ready) {
        try {
          this.ipc.clearActivity();
        } catch (_) {}
      }
      if (this.stateEngine) {
        this.stateEngine.clear();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cleared: true }));
      return;
    }

    if (req.method === 'POST' && pathname === '/stop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stopping: true }));
      setImmediate(() => this.stop());
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  }

  _parseJsonBody(req, res, callback) {
    const chunks = [];
    let totalBytes = 0;
    let exceeded = false;

    req.on('data', (chunk) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > DAEMON_CONFIG.MAX_PAYLOAD_SIZE_BYTES) {
        exceeded = true;
        chunks.length = 0;
        req.pause();
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ error: 'Payload too large' }));
        }
        return;
      }
      chunks.push(buf);
    });

    req.on('error', () => {});

    req.on('end', () => {
      if (exceeded) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const data = raw.trim() ? JSON.parse(raw) : {};
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'JSON payload must be an object' }));
          return;
        }
        callback(data);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
      }
    });
  }

  static getPidFilePath() {
    const dir = path.join(os.homedir(), '.acourd');
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (_) {}
    }
    return path.join(dir, DAEMON_CONFIG.PID_FILE_NAME);
  }

  _writePidFile() {
    if (this.pidFile === false) return;
    try {
      const pidPath = typeof this.pidFile === 'string' ? this.pidFile : AcourdDaemon.getPidFilePath();
      fs.writeFileSync(pidPath, JSON.stringify({ pid: process.pid, port: this.port, time: Date.now() }));
    } catch (_) {}
  }

  _removePidFile() {
    if (this.pidFile === false) return;
    try {
      const pidPath = typeof this.pidFile === 'string' ? this.pidFile : AcourdDaemon.getPidFilePath();
      if (fs.existsSync(pidPath)) {
        fs.unlinkSync(pidPath);
      }
    } catch (_) {}
  }

  /**
   * Graceful shutdown of HTTP server, IPC, timers, and PID file.
   */
  async stop() {
    this.isShuttingDown = true;
    this._clearReconnect();
    this._stopStaleWatchdog();

    if (this.stateEngine) {
      this.stateEngine.destroy();
    }

    if (this.ipc) {
      if (this.ipc.ready) {
        try {
          this.ipc.clearActivity();
        } catch (_) {}
      }
      this.ipc.disconnect();
    }

    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
    }

    this._removePidFile();
    this.emit('stop');
    return { ok: true };
  }

  /**
   * Helper: checks if daemon is running on port.
   */
  static isRunning(port = DAEMON_CONFIG.DEFAULT_PORT, host = DAEMON_CONFIG.DEFAULT_HOST) {
    return new Promise((resolve) => {
      const req = http.get(`http://${host}:${port}/status`, { timeout: 800 }, (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d; });
        res.on('end', () => {
          try {
            const data = JSON.parse(raw);
            resolve(Boolean(data && data.ok));
          } catch (_) {
            resolve(false);
          }
        });
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /**
   * Helper: ensures daemon is running, spawning detached process if absent.
   */
  static async ensureRunning(options = {}) {
    const port = options.port || DAEMON_CONFIG.DEFAULT_PORT;
    const host = options.host || DAEMON_CONFIG.DEFAULT_HOST;

    const alreadyRunning = await AcourdDaemon.isRunning(port, host);
    if (alreadyRunning) {
      return { spawned: false, running: true };
    }

    // Spawn detached daemon process
    const cliPath = path.resolve(__dirname, '../bin/acourd.js');
    const child = spawn(process.execPath, [cliPath, 'daemon'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();

    // Poll until ready (max 3000ms)
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      if (await AcourdDaemon.isRunning(port, host)) {
        return { spawned: true, running: true, pid: child.pid };
      }
    }

    throw new Error('Failed to autospawn Acourd RPC daemon within timeout.');
  }
}
