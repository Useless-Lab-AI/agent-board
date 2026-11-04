import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { SessionStore } from './session-store.js';

export interface LanEndpoint {
  name: string;
  address: string;
  url: string;
  kind: 'lan' | 'tailscale' | 'virtual';
}

export interface TunnelState {
  status: 'stopped' | 'starting' | 'running' | 'error';
  url: string | null;
  provider: 'cloudflared' | 'localhost.run' | null;
  error: string | null;
  reconnecting?: boolean;
}

export interface RemoteControlStatus {
  enabled: boolean;
  isRemoteClient: boolean;
  deviceName: string;
  port: number;
  lanEndpoints: LanEndpoint[];
  primaryLanUrl: string;
  customUrl: string;
  tunnel: TunnelState;
  token?: string;
}

const VIRTUAL_ADAPTER_RE =
  /vEthernet|WSL|Docker|VMware|VirtualBox|Hyper-V|Loopback|Default Switch|vboxnet|virbr|br-/i;
const TAILSCALE_ADAPTER_RE = /tailscale|utun|wg/i;

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  // CGNAT 100.64.0.0/10 used by Tailscale
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function lanPriority(endpoint: LanEndpoint): number {
  if (endpoint.kind === 'lan') {
    if (endpoint.address.startsWith('192.168.')) return 1;
    if (endpoint.address.startsWith('10.')) return 2;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(endpoint.address)) return 3;
    return 4;
  }
  if (endpoint.kind === 'tailscale') return 5;
  return 10;
}

export function discoverLanEndpoints(port: number): LanEndpoint[] {
  const interfaces = os.networkInterfaces();
  const all: LanEndpoint[] = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      const isIPv4 = addr.family === 'IPv4' || (addr.family as unknown) === 4;
      if (!isIPv4 || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // link-local

      let kind: LanEndpoint['kind'] = 'lan';
      if (isTailscaleIp(addr.address) || TAILSCALE_ADAPTER_RE.test(name)) {
        kind = 'tailscale';
      } else if (VIRTUAL_ADAPTER_RE.test(name)) {
        kind = 'virtual';
      }

      all.push({
        name,
        address: addr.address,
        url: `http://${addr.address}:${port}`,
        kind,
      });
    }
  }

  all.sort((a, b) => lanPriority(a) - lanPriority(b));
  const nonVirtual = all.filter((item) => item.kind !== 'virtual');
  return nonVirtual.length > 0 ? nonVirtual : all;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function extractRequestToken(req: IncomingMessage, port: number): string | null {
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const queryToken = url.searchParams.get('rc') ?? url.searchParams.get('token');
    if (queryToken && queryToken.trim()) return queryToken.trim();
  } catch {}

  const headerToken = req.headers['x-agent-board-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }

  const cookies = parseCookies(req.headers.cookie);
  if (cookies.agent_board_rc) {
    return cookies.agent_board_rc;
  }

  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer) {
    try {
      const refUrl = new URL(referer);
      const refToken = refUrl.searchParams.get('rc') ?? refUrl.searchParams.get('token');
      if (refToken && refToken.trim()) return refToken.trim();
    } catch {}
  }

  return null;
}

export class RemoteControlManager {
  private readonly store: SessionStore;
  private readonly port: number;
  private readonly onChange?: () => void;
  private tunnelProc: ChildProcess | null = null;
  private desiredRunning = false;
  private everConnected = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private healthProbeBusy = false;
  private tunnelStartedAt = 0;
  private cachedCloudflaredBin: string | null = null;
  private cloudflaredUnreachable = false;
  private tunnelState: TunnelState = {
    status: 'stopped',
    url: null,
    provider: null,
    error: null,
    reconnecting: false,
  };

  constructor(store: SessionStore, port: number, onChange?: () => void) {
    this.store = store;
    this.port = port;
    this.onChange = onChange;

    if (!this.store.getSetting('remote_control_token')) {
      this.store.setSetting('remote_control_token', randomBytes(24).toString('base64url'));
    }
    if (this.store.getSetting('remote_control_enabled') === undefined) {
      this.store.setSetting('remote_control_enabled', 'true');
    }
    if (!this.store.getSetting('remote_control_device_name')) {
      this.store.setSetting('remote_control_device_name', os.hostname() || 'My Desktop');
    }
    if (this.isEnabled()) {
      this.ensureWindowsFirewallRule();
    }
  }

  private ensureWindowsFirewallRule(): void {
    if (process.platform !== 'win32') return;
    const ruleName = `Agent Board Remote Control (TCP ${this.port})`;
    try {
      const check = spawn(
        'netsh',
        ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`],
        { stdio: 'ignore', windowsHide: true },
      );
      check.on('error', () => {});
      check.on('exit', (code) => {
        if (code === 0) return;
        const cmd = [
          `netsh advfirewall firewall set rule name="agent board.exe" new action=allow profile=any 2>$null`,
          `netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=TCP localport=${this.port} profile=any`,
        ].join('; ');
        const elevate = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            `Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',${JSON.stringify(cmd)}`,
          ],
          { stdio: 'ignore', windowsHide: true },
        );
        elevate.on('error', () => {});
      });
    } catch {}
  }

  isEnabled(): boolean {
    return this.store.getSetting('remote_control_enabled') !== 'false';
  }

  setEnabled(enabled: boolean): void {
    this.store.setSetting('remote_control_enabled', enabled ? 'true' : 'false');
    if (enabled) {
      this.ensureWindowsFirewallRule();
    } else {
      this.stopTunnel();
    }
    this.onChange?.();
  }

  getToken(): string {
    let token = this.store.getSetting('remote_control_token');
    if (!token) {
      token = randomBytes(24).toString('base64url');
      this.store.setSetting('remote_control_token', token);
    }
    return token;
  }

  rotateToken(): string {
    const next = randomBytes(24).toString('base64url');
    this.store.setSetting('remote_control_token', next);
    this.onChange?.();
    return next;
  }

  getDeviceName(): string {
    return this.store.getSetting('remote_control_device_name') || os.hostname() || 'My Desktop';
  }

  setDeviceName(name: string): void {
    const clean = name.trim().slice(0, 64) || os.hostname() || 'My Desktop';
    this.store.setSetting('remote_control_device_name', clean);
    this.onChange?.();
  }

  getCustomUrl(): string {
    return this.store.getSetting('remote_control_custom_url') || '';
  }

  setCustomUrl(url: string): void {
    const clean = url.trim().replace(/\/+$/, '');
    this.store.setSetting('remote_control_custom_url', clean);
    this.onChange?.();
  }

  verifyToken(candidate: string | null | undefined): boolean {
    if (!this.isEnabled() || !candidate) return false;
    const expected = this.getToken();
    const a = Buffer.from(candidate);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  getStatus(isRemoteClient: boolean): RemoteControlStatus {
    const lanEndpoints = discoverLanEndpoints(this.port);
    const primaryLanUrl = lanEndpoints[0]?.url ?? `http://127.0.0.1:${this.port}`;
    return {
      enabled: this.isEnabled(),
      isRemoteClient,
      deviceName: this.getDeviceName(),
      port: this.port,
      lanEndpoints,
      primaryLanUrl,
      customUrl: this.getCustomUrl(),
      tunnel: { ...this.tunnelState },
      token: this.getToken(),
    };
  }

  async startTunnel(): Promise<TunnelState> {
    if (
      this.tunnelState.status === 'running' ||
      (this.tunnelState.status === 'starting' && !this.reconnectTimer)
    ) {
      return { ...this.tunnelState };
    }
    if (!this.isEnabled()) {
      this.setEnabled(true);
    }

    return this.beginTunnelSession(false);
  }

  async restartTunnel(): Promise<TunnelState> {
    this.cloudflaredUnreachable = false;
    if (!this.isEnabled()) {
      this.setEnabled(true);
    }
    return this.beginTunnelSession(true);
  }

  private async beginTunnelSession(isRestart: boolean): Promise<TunnelState> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHealthMonitor();
    this.killActiveTunnelProcess();

    this.desiredRunning = true;
    if (isRestart) {
      this.everConnected = false;
    }
    this.reconnectAttempts = 0;
    this.tunnelState = {
      status: 'starting',
      url: null,
      provider: null,
      error: null,
      reconnecting: false,
    };
    this.onChange?.();

    return this.connectOnce(false);
  }

  stopTunnel(): TunnelState {
    this.desiredRunning = false;
    this.everConnected = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHealthMonitor();
    this.killActiveTunnelProcess();
    this.tunnelState = {
      status: 'stopped',
      url: null,
      provider: null,
      error: null,
      reconnecting: false,
    };
    this.onChange?.();
    return { ...this.tunnelState };
  }

  private killActiveTunnelProcess(): void {
    const proc = this.tunnelProc;
    if (!proc) return;
    this.tunnelProc = null;
    try {
      proc.stdin?.destroy();
    } catch {}
    try {
      proc.stdout?.removeAllListeners();
      proc.stderr?.removeAllListeners();
      proc.kill();
    } catch {}
  }

  private onTunnelConnected(): void {
    this.everConnected = true;
    this.reconnectAttempts = 0;
    this.tunnelStartedAt = Date.now();
    this.startHealthMonitor();
  }

  private scheduleAutoReconnect(reason: string): void {
    if (!this.desiredRunning) return;
    if (this.reconnectTimer) return;
    this.clearHealthMonitor();
    this.killActiveTunnelProcess();

    const delayMs = Math.min(15000, 1500 * Math.pow(2, Math.min(this.reconnectAttempts, 3)));
    this.reconnectAttempts += 1;
    this.tunnelState = {
      status: 'starting',
      url: null,
      provider: this.tunnelState.provider,
      error: reason,
      reconnecting: true,
    };
    this.onChange?.();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.desiredRunning) return;
      void this.connectOnce(true);
    }, delayMs);
  }

  private clearHealthMonitor(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.healthProbeBusy = false;
  }

  private startHealthMonitor(): void {
    this.clearHealthMonitor();
    this.healthTimer = setInterval(() => {
      if (
        this.healthProbeBusy ||
        !this.desiredRunning ||
        this.tunnelState.status !== 'running' ||
        !this.tunnelState.url
      ) {
        return;
      }
      // Give newly allocated quick tunnels 15s for edge DNS propagation before probing
      if (Date.now() - this.tunnelStartedAt < 15000) {
        return;
      }
      const checkedUrl = this.tunnelState.url;
      this.healthProbeBusy = true;
      void (async () => {
        try {
          const first = await this.probeTunnelAlive(checkedUrl);
          if (first !== 'dead_tunnel') return;
          await new Promise((r) => setTimeout(r, 3000));
          if (
            !this.desiredRunning ||
            this.tunnelState.status !== 'running' ||
            this.tunnelState.url !== checkedUrl
          ) {
            return;
          }
          const second = await this.probeTunnelAlive(checkedUrl);
          if (
            second === 'dead_tunnel' &&
            this.desiredRunning &&
            this.tunnelState.status === 'running' &&
            this.tunnelState.url === checkedUrl
          ) {
            this.scheduleAutoReconnect('检测到公网隧道边缘节点已失效，正在自动重新建立连接…');
          }
        } finally {
          this.healthProbeBusy = false;
        }
      })();
    }, 25000);
  }

  private async verifyInitialReachability(
    tunnelUrl: string,
  ): Promise<'alive' | 'dead_tunnel' | 'inconclusive'> {
    const delays = [400, 900, 1400];
    let lastResult: 'alive' | 'dead_tunnel' | 'inconclusive' = 'inconclusive';
    for (let i = 0; i < delays.length; i++) {
      if (!this.desiredRunning) return 'inconclusive';
      await new Promise((r) => setTimeout(r, delays[i]));
      if (!this.desiredRunning) return 'inconclusive';
      lastResult = await this.probeTunnelAlive(tunnelUrl, 4000);
      if (lastResult === 'alive') return 'alive';
    }
    return lastResult;
  }

  private async probeTunnelAlive(
    tunnelUrl: string,
    timeoutMs = 8000,
  ): Promise<'alive' | 'dead_tunnel' | 'inconclusive'> {
    try {
      const res = await fetch(`${tunnelUrl.replace(/\/+$/, '')}/api/ping`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
          'User-Agent': 'Agent-Board-Tunnel-Monitor/1.0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = (await res.text().catch(() => '')).trim();
      if (res.status === 200 && body.includes('"ok":true')) {
        return 'alive';
      }
      const isAuthoritativeDead =
        res.status === 530 ||
        /^no tunnel$/i.test(body) ||
        /no tunnel here|tunnel .* not found|error 1033|argo tunnel error/i.test(body);
      if (isAuthoritativeDead) {
        return 'dead_tunnel';
      }
      return 'inconclusive';
    } catch {
      return 'inconclusive';
    }
  }

  private async connectOnce(isAutoReconnect: boolean): Promise<TunnelState> {
    if (!this.desiredRunning) return { ...this.tunnelState };

    const preferCloudflared =
      process.env.AGENT_BOARD_TUNNEL_PROVIDER?.trim().toLowerCase() === 'cloudflared';

    const tryLocalhostRun = async (): Promise<TunnelState | null> => {
      const lhrCandidate = await this.launchLocalhostRun();
      if (!this.desiredRunning) {
        this.killActiveTunnelProcess();
        return { ...this.tunnelState };
      }
      if (lhrCandidate.status === 'running' && lhrCandidate.url) {
        const lhrReach = await this.verifyInitialReachability(lhrCandidate.url);
        if (!this.desiredRunning) {
          this.killActiveTunnelProcess();
          return { ...this.tunnelState };
        }
        if (lhrReach !== 'dead_tunnel') {
          this.tunnelState = { ...lhrCandidate };
          this.onTunnelConnected();
          this.onChange?.();
          return { ...this.tunnelState };
        }
        this.killActiveTunnelProcess();
      }
      return null;
    };

    const tryCloudflared = async (): Promise<TunnelState | null> => {
      const cfBin = this.cloudflaredUnreachable ? null : await this.resolveCloudflaredBinary();
      if (!cfBin || !this.desiredRunning) return null;
      const cfCandidate = await this.launchCloudflared(cfBin);
      if (!this.desiredRunning) {
        this.killActiveTunnelProcess();
        return { ...this.tunnelState };
      }
      if (cfCandidate.status === 'running' && cfCandidate.url) {
        const reach = await this.verifyInitialReachability(cfCandidate.url);
        if (!this.desiredRunning) {
          this.killActiveTunnelProcess();
          return { ...this.tunnelState };
        }
        if (reach === 'alive') {
          this.tunnelState = { ...cfCandidate };
          this.onTunnelConnected();
          this.onChange?.();
          return { ...this.tunnelState };
        }
        this.cloudflaredUnreachable = true;
        this.killActiveTunnelProcess();
      }
      return null;
    };

    // Prefer localhost.run (*.lhr.life) by default because it supports unbuffered SSE streaming
    // and is directly reachable from cellular (5G) networks without TLS SNI resets; automatically
    // fall back to cloudflared over HTTPS/443 when outbound SSH (port 22) is blocked.
    const steps = preferCloudflared
      ? [tryCloudflared, tryLocalhostRun]
      : [tryLocalhostRun, tryCloudflared];

    for (const step of steps) {
      const connected = await step();
      if (!this.desiredRunning) return { ...this.tunnelState };
      if (connected && connected.status === 'running') {
        return connected;
      }
    }

    const errMsg = '无法建立公网隧道，请检查网络连接或防火墙设置';
    if (isAutoReconnect || this.everConnected) {
      this.scheduleAutoReconnect(errMsg);
      return { ...this.tunnelState };
    }

    this.desiredRunning = false;
    this.tunnelState = {
      status: 'error',
      url: null,
      provider: this.tunnelState.provider,
      error: errMsg,
      reconnecting: false,
    };
    this.onChange?.();
    return { ...this.tunnelState };
  }

  private async resolveCloudflaredBinary(): Promise<string | null> {
    if (this.cachedCloudflaredBin) {
      if (
        this.cachedCloudflaredBin === 'cloudflared' ||
        existsSync(this.cachedCloudflaredBin)
      ) {
        return this.cachedCloudflaredBin;
      }
      this.cachedCloudflaredBin = null;
    }

    const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const home = os.homedir();
    const candidates: string[] = [];

    if (process.env.AGENT_BOARD_CLOUDFLARED_PATH?.trim()) {
      candidates.push(process.env.AGENT_BOARD_CLOUDFLARED_PATH.trim());
    }
    candidates.push(path.join(this.store.directory, 'bin', exe));
    candidates.push('cloudflared');
    candidates.push(path.join(home, '.codex', 'tunnel-client', exe));

    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      candidates.push(
        path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
        path.join(home, 'scoop', 'shims', 'cloudflared.exe'),
        'C:\\ProgramData\\chocolatey\\bin\\cloudflared.exe',
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      );
    } else {
      candidates.push(
        '/opt/homebrew/bin/cloudflared',
        '/usr/local/bin/cloudflared',
        '/usr/bin/cloudflared',
      );
    }

    for (const candidate of candidates) {
      if (candidate !== 'cloudflared' && !existsSync(candidate)) continue;
      if (await this.checkCommandAvailable(candidate, ['--version'])) {
        this.cachedCloudflaredBin = candidate;
        return candidate;
      }
    }
    return null;
  }

  private checkCommandAvailable(cmd: string, args: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          resolve(false);
        }, 2000);
        child.on('error', () => {
          clearTimeout(timer);
          resolve(false);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
      } catch {
        resolve(false);
      }
    });
  }

  private launchCloudflared(binPath: string): Promise<TunnelState> {
    return new Promise((resolve) => {
      let settled = false;
      let discoveredUrl: string | null = null;
      let edgeRegistered = false;
      let readyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      let lostEdgeTimer: ReturnType<typeof setTimeout> | null = null;
      const activeConnIndexes = new Set<string>();
      let lineBuf = '';

      const clearLocalTimers = () => {
        if (readyFallbackTimer) {
          clearTimeout(readyFallbackTimer);
          readyFallbackTimer = null;
        }
        if (lostEdgeTimer) {
          clearTimeout(lostEdgeTimer);
          lostEdgeTimer = null;
        }
        clearTimeout(startupTimer);
      };

      const finish = (stateOverride?: TunnelState) => {
        if (!settled) {
          settled = true;
          if (readyFallbackTimer) {
            clearTimeout(readyFallbackTimer);
            readyFallbackTimer = null;
          }
          clearTimeout(startupTimer);
          resolve(stateOverride ? { ...stateOverride } : { ...this.tunnelState });
        }
      };

      const promoteToRunning = () => {
        if (!discoveredUrl || this.tunnelProc !== proc || !this.desiredRunning) return;
        finish({
          status: 'running',
          url: discoveredUrl,
          provider: 'cloudflared',
          error: null,
          reconnecting: false,
        });
      };

      const proc = spawn(
        binPath,
        [
          'tunnel',
          '--url',
          `http://127.0.0.1:${this.port}`,
          '--protocol',
          'http2',
          '--edge-ip-version',
          '4',
          '--no-autoupdate',
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      this.tunnelProc = proc;
      this.tunnelState.provider = 'cloudflared';

      const processLine = (line: string) => {
        if (this.tunnelProc !== proc) return;
        const urlMatch = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (urlMatch && discoveredUrl !== urlMatch[0]) {
          discoveredUrl = urlMatch[0];
          if (edgeRegistered) {
            promoteToRunning();
          } else if (!readyFallbackTimer) {
            readyFallbackTimer = setTimeout(() => {
              readyFallbackTimer = null;
              promoteToRunning();
            }, 2500);
          }
        }

        const regMatch = line.match(/Registered tunnel connection\s+connIndex=(\d+)/i);
        if (regMatch || /Connection .* registered/i.test(line)) {
          edgeRegistered = true;
          activeConnIndexes.add(regMatch?.[1] ?? '0');
          if (lostEdgeTimer) {
            clearTimeout(lostEdgeTimer);
            lostEdgeTimer = null;
          }
          if (discoveredUrl) {
            promoteToRunning();
          }
        }

        const unregMatch = line.match(/Unregistered tunnel connection\s+connIndex=(\d+)/i);
        if (unregMatch) {
          activeConnIndexes.delete(unregMatch[1]);
          if (edgeRegistered && activeConnIndexes.size === 0 && !lostEdgeTimer) {
            lostEdgeTimer = setTimeout(() => {
              lostEdgeTimer = null;
              if (
                this.tunnelProc === proc &&
                this.desiredRunning &&
                activeConnIndexes.size === 0
              ) {
                this.scheduleAutoReconnect('Cloudflare 隧道边缘连接已断开，正在自动重连…');
              }
            }, 20000);
          }
        }
      };

      const handleOutput = (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const l of lines) {
          processLine(l);
        }
        if (lineBuf.includes('.trycloudflare.com')) {
          processLine(lineBuf);
        }
      };

      proc.stdout?.on('data', handleOutput);
      proc.stderr?.on('data', handleOutput);

      proc.on('error', (err) => {
        clearLocalTimers();
        const failedState: TunnelState = {
          status: 'error',
          url: null,
          provider: 'cloudflared',
          error: err.message,
          reconnecting: false,
        };
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          if (!settled) {
            finish(failedState);
            return;
          }
          if (this.desiredRunning) {
            this.scheduleAutoReconnect(`Cloudflare 隧道异常 (${err.message})，正在自动重连…`);
          } else {
            this.tunnelState = failedState;
            this.onChange?.();
          }
        } else {
          finish(failedState);
        }
      });

      proc.on('exit', (code) => {
        clearLocalTimers();
        const exitMsg = `Cloudflare 隧道进程已退出 (code ${code ?? 'unknown'})`;
        const failedState: TunnelState = {
          status: 'error',
          url: null,
          provider: 'cloudflared',
          error: exitMsg,
          reconnecting: false,
        };
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          if (!settled) {
            finish(failedState);
            return;
          }
          if (this.desiredRunning) {
            this.scheduleAutoReconnect(`${exitMsg}，正在自动重连…`);
          } else if (this.tunnelState.status !== 'stopped') {
            this.tunnelState = failedState;
            this.onChange?.();
          }
        } else {
          finish(failedState);
        }
      });

      const startupTimer = setTimeout(() => {
        if (!settled) {
          if (discoveredUrl) {
            promoteToRunning();
            return;
          }
          if (this.tunnelProc === proc) {
            this.killActiveTunnelProcess();
          }
          finish({
            status: 'error',
            url: null,
            provider: 'cloudflared',
            error: 'Cloudflare 隧道建立超时',
            reconnecting: false,
          });
        }
      }, 20000);
    });
  }

  private launchLocalhostRun(): Promise<TunnelState> {
    return new Promise((resolve) => {
      let settled = false;
      let lineBuf = '';

      const finish = (stateOverride?: TunnelState) => {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          resolve(stateOverride ? { ...stateOverride } : { ...this.tunnelState });
        }
      };

      const proc = spawn(
        'ssh',
        [
          '-T',
          '-o',
          'StrictHostKeyChecking=no',
          '-o',
          'UserKnownHostsFile=/dev/null',
          '-o',
          'ServerAliveInterval=15',
          '-o',
          'ServerAliveCountMax=2',
          '-o',
          'TCPKeepAlive=yes',
          '-o',
          'ConnectTimeout=10',
          '-o',
          'ExitOnForwardFailure=yes',
          '-R',
          `80:127.0.0.1:${this.port}`,
          'nokey@localhost.run',
        ],
        {
          // Keep stdin pipe open! Passing 'ignore' (/dev/null EOF) causes localhost.run's
          // SSH server to tear down the HTTP reverse-proxy channel right after printing the banner.
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      this.tunnelProc = proc;
      this.tunnelState.provider = 'localhost.run';

      const processLine = (line: string) => {
        if (this.tunnelProc !== proc || !this.desiredRunning) return;
        const match = line.match(/https:\/\/[a-z0-9-]+\.lhr\.life/i);
        if (match) {
          if (!settled) {
            finish({
              status: 'running',
              url: match[0],
              provider: 'localhost.run',
              error: null,
              reconnecting: false,
            });
            return;
          }
          if (this.tunnelState.url !== match[0]) {
            this.tunnelState = {
              status: 'running',
              url: match[0],
              provider: 'localhost.run',
              error: null,
              reconnecting: false,
            };
            this.tunnelStartedAt = Date.now();
            this.onChange?.();
          }
          return;
        }
        if (
          /remote port forwarding failed|administratively prohibited|tunnel closed|connection closed by remote host/i.test(
            line,
          )
        ) {
          if (!settled) {
            if (this.tunnelProc === proc) {
              this.killActiveTunnelProcess();
            }
            finish({
              status: 'error',
              url: null,
              provider: 'localhost.run',
              error: 'SSH 远程端口转发被拒绝或已断开',
              reconnecting: false,
            });
          } else if (this.desiredRunning) {
            this.scheduleAutoReconnect('SSH 隧道端口转发已断开，正在自动重连…');
          }
        }
      };

      const handleOutput = (chunk: Buffer) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const l of lines) {
          processLine(l);
        }
        if (lineBuf.includes('.lhr.life')) {
          processLine(lineBuf);
        }
      };

      proc.stdout?.on('data', handleOutput);
      proc.stderr?.on('data', handleOutput);

      proc.on('error', (err) => {
        clearTimeout(startupTimer);
        const failedState: TunnelState = {
          status: 'error',
          url: null,
          provider: 'localhost.run',
          error: err.message,
          reconnecting: false,
        };
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          if (!settled) {
            finish(failedState);
            return;
          }
          if (this.desiredRunning) {
            this.scheduleAutoReconnect(`SSH 公网隧道异常 (${err.message})，正在自动重连…`);
          } else {
            this.tunnelState = failedState;
            this.onChange?.();
          }
        } else {
          finish(failedState);
        }
      });

      proc.on('exit', (code) => {
        clearTimeout(startupTimer);
        const exitMsg = `SSH 公网隧道已断开 (code ${code ?? 'unknown'})`;
        const failedState: TunnelState = {
          status: 'error',
          url: null,
          provider: 'localhost.run',
          error: exitMsg,
          reconnecting: false,
        };
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          if (!settled) {
            finish(failedState);
            return;
          }
          if (this.desiredRunning) {
            this.scheduleAutoReconnect(`${exitMsg}，正在自动重连…`);
          } else if (this.tunnelState.status !== 'stopped') {
            this.tunnelState = failedState;
            this.onChange?.();
          }
        } else {
          finish(failedState);
        }
      });

      const startupTimer = setTimeout(() => {
        if (!settled) {
          if (this.tunnelProc === proc) {
            this.killActiveTunnelProcess();
          }
          finish({
            status: 'error',
            url: null,
            provider: 'localhost.run',
            error: 'SSH 公网隧道连接超时，请检查网络或防火墙',
            reconnecting: false,
          });
        }
      }, 15000);
    });
  }
}
