import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type {
  BroadcastChannelChoice,
  BroadcastChannelStatus,
  BroadcastItem,
  BroadcastState,
  DisplayEvent,
  Provider,
  SessionView,
} from '../shared/types.js';
import { getAgentApiRunner } from './antigravity-client.js';
import {
  deleteAntigravityConversationRpc,
  resolveAntigravityCredentials,
} from './antigravity-ls.js';
import type { Discovery, NativeSession } from './discovery.js';
import type { EventReader } from './event-reader.js';
import { hash } from './security.js';
import type { SessionStore } from './session-store.js';

const DEFAULT_BROADCAST_COOLDOWN_MS = 5 * 60_000; // >= 5 minutes between background AI summaries
const RUNNING_COOLDOWN_MS = Math.max(
  1_000,
  Number(process.env.AGENT_BOARD_BROADCAST_COOLDOWN_MS) || DEFAULT_BROADCAST_COOLDOWN_MS,
);
const CHANNEL_BACKOFF_MS = 20_000;
const CLI_PROBE_TTL_MS = 120_000;
const IN_FLIGHT_WATCHDOG_MS = 45_000;
const RECOVERY_DELAYS_MS = [10_000, 30_000, 120_000, 300_000];
const CODEX_TASK_STARTED_WINDOW_MS = 300_000;

interface ResolvedCliExecutable {
  command: string;
  prefixArgs: string[];
  envPatch?: Record<string, string>;
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  try {
    child.stdin?.destroy();
  } catch {}
  try {
    child.stdout?.destroy();
  } catch {}
  try {
    child.stderr?.destroy();
  } catch {}
  if (process.platform === 'win32' && pid && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {}
  }
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function runProcessWithTimeout(opts: {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  stdinText?: string;
  timeoutMs: number;
  timeoutLabel: string;
  allowNonZeroWithOutput?: () => boolean;
}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let out = '';
    let err = '';
    let child: ChildProcess;

    try {
      child = spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: opts.shell ?? false,
        windowsHide: true,
        stdio: [opts.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      reject(spawnErr);
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChildTree(child);
      reject(new Error(opts.timeoutLabel));
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildTree(child);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !opts.allowNonZeroWithOutput?.() && !out.trim()) {
        reject(new Error(err.trim() || `${opts.command} exited with code ${code}`));
        return;
      }
      resolve({ stdout: out, stderr: err, code });
    });

    if (opts.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.write(opts.stdinText);
      child.stdin.end();
    }
  });
}

interface StoredAgSession {
  cascadeId: string;
  turns: number;
  createdAt: number;
}

interface CodexFastModel {
  slug: string;
  label: string;
  effort: string;
}

interface SessionDigest {
  shortKey: string;
  sessionId: string;
  provider: Provider;
  title: string;
  projectName?: string;
  execution: SessionView['execution'];
  stateReason: string;
  updatedAt: number;
  goal: string;
  recentSteps: string[];
  fallbackSummary: string;
}

function cleanSnippet(raw: string, maxLen = 110): string {
  if (!raw) return '';
  const text = raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[(?:图片|Image):\s*[^\]]+\]/gi, '[图片]')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[#>*\-\d.]+\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function resolveProjectShortName(cwd: string): string | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  const cleaned = cwd.trim().replace(/[/\\]+$/, '');
  if (!cleaned) return undefined;
  const base = path.basename(cleaned);
  if (!base || /^[a-z]:$/i.test(base)) return undefined;
  return base;
}

function parseVersionScore(text: string): number {
  const m = text.match(/(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) ? n : 0;
}

function formatClaudeModelDisplay(rawModelId: string): string {
  const lower = rawModelId.toLowerCase();
  const verMatch = lower.match(/claude-(?:haiku|sonnet|opus|fable)-(\d+)[.-](\d+)/);
  const ver = verMatch ? ` ${verMatch[1]}.${verMatch[2]}` : '';
  if (lower.includes('haiku')) return `Claude Haiku${ver} (Low)`;
  if (lower.includes('sonnet')) return `Claude Sonnet${ver} (Low)`;
  if (lower.includes('opus')) return `Claude Opus${ver} (Low)`;
  return `${rawModelId} (Low)`;
}

export interface ProgressBroadcasterOptions {
  store: SessionStore;
  discovery: Discovery;
  events: EventReader;
  codexHome: string;
  claudeHome: string;
  antigravityHome: string;
  getViews: () => SessionView[];
  hasActiveViewers: () => boolean;
  isInitialized?: () => boolean;
  onBroadcast: (state: BroadcastState) => void;
}

export class ProgressBroadcaster {
  private readonly sandboxDir: string;
  private readonly minimalCodexHome: string;
  private readonly startedAt = Date.now();
  private enabled: boolean;
  private channelPreference: BroadcastChannelChoice;
  private locale: string;
  private hiddenNativeIds = new Set<string>();

  private state: BroadcastState;
  private seq = 1;
  private evalEpoch = 0;
  private lastLocalSignature = '';
  private lastSummarizedSignature = '';
  private lastMilestoneSignature = '';
  private lastLlmCompletedAt = 0;
  private degradedFromPreferred = false;
  private inFlight = false;
  private inFlightStartedAt = 0;
  private pendingEvaluate = false;
  private pendingForceWake = false;
  private pendingForceProbe = false;
  private debounceTimer?: NodeJS.Timeout;
  private debounceScheduledImmediate = false;
  private cooldownTimer?: NodeJS.Timeout;
  private recoveryTimer?: NodeJS.Timeout;
  private activeWindowTimer?: NodeJS.Timeout;
  private recoveryAttempt = 0;
  private closed = false;

  private channelBackoffUntil = new Map<Provider, number>();
  private cliResolveCache = new Map<
    string,
    { resolved: ResolvedCliExecutable | null; checkedAt: number }
  >();
  private codexCacheMemo?: { mtimeMs: number; model: CodexFastModel | null };
  private minimalCodexSyncSig = '';
  private lastResolvedClaudeModel = 'Claude Haiku (Low)';
  private cachedChannelStatuses: BroadcastChannelStatus[] = [
    { provider: 'codex', available: false, model: null },
    { provider: 'claude', available: false, model: null },
  ];
  private lastChannelProbeAt = 0;
  private inFlightProbe?: Promise<BroadcastChannelStatus[]>;

  constructor(private readonly opts: ProgressBroadcasterOptions) {
    this.sandboxDir = path.join(opts.store.directory, 'broadcaster-sandbox');
    this.minimalCodexHome = path.join(this.sandboxDir, 'codex-home');
    try {
      mkdirSync(this.sandboxDir, { recursive: true });
    } catch {}

    this.enabled = opts.store.getSetting('broadcaster_enabled') !== '0';
    const savedPref = opts.store.getSetting('broadcaster_channel_pref');
    if (savedPref === 'antigravity') {
      // Antigravity Desktop fires OS Toast Notifications on every Hub conversation turn; migrate to silent auto
      this.channelPreference = 'auto';
      const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
        opts.store.setSetting('broadcaster_channel_pref', 'auto');
      } catch {}
    } else {
      this.channelPreference = savedPref === 'codex' || savedPref === 'claude' ? savedPref : 'auto';
    }
    this.locale = opts.store.getSetting('broadcaster_locale') || 'zh-CN';

    // Restore hidden native IDs so historical broadcaster sessions never leak into the board
    const legacyAgIdsToDelete = new Set<string>();
    try {
      const rawHidden = opts.store.getSetting('broadcaster_hidden_ids');
      if (rawHidden) {
        const list = JSON.parse(rawHidden);
        if (Array.isArray(list)) {
          for (const id of list) {
            if (typeof id === 'string' && id) {
              this.hiddenNativeIds.add(id);
              opts.discovery.ignoredNativeIds.add(id);
              legacyAgIdsToDelete.add(id);
            }
          }
        }
      }
    } catch {}

    let hadStoredAgSession = false;
    try {
      const rawAg = opts.store.getSetting('broadcaster_ag_session');
      if (rawAg) {
        hadStoredAgSession = true;
        const parsed = JSON.parse(rawAg) as StoredAgSession;
        if (parsed && typeof parsed.cascadeId === 'string' && parsed.cascadeId) {
          this.registerHiddenNativeId(parsed.cascadeId);
          legacyAgIdsToDelete.add(parsed.cascadeId);
        }
        opts.store.setSetting('broadcaster_ag_session', '');
      }
    } catch {}

    if (
      (hadStoredAgSession ||
        (legacyAgIdsToDelete.size > 0 &&
          opts.store.getSetting('broadcaster_ag_cleaned') !== '1')) &&
      !process.env.AGENT_BOARD_ANTIGRAVITY_HOME
    ) {
      void this.cleanupLegacyAntigravitySessions([...legacyAgIdsToDelete]);
    }

    let restoredCached: Partial<BroadcastState> | null = null;
    let restoredSig = '';
    try {
      const rawState = opts.store.getSetting('broadcaster_cached_state');
      if (rawState) {
        const parsed = JSON.parse(rawState);
        if (parsed && typeof parsed === 'object') {
          restoredCached = parsed.state ?? null;
          restoredSig = typeof parsed.signature === 'string' ? parsed.signature : '';
        }
      }
    } catch {}

    const restoredChannel =
      restoredCached?.activeChannel === 'codex' || restoredCached?.activeChannel === 'claude'
        ? restoredCached.activeChannel
        : null;

    this.state = {
      seq: this.seq,
      enabled: this.enabled,
      channelPreference: this.channelPreference,
      activeChannel: restoredChannel,
      activeModel: restoredChannel ? (restoredCached?.activeModel ?? null) : null,
      generating: false,
      mode: restoredCached?.mode ?? 'idle',
      headline: restoredCached?.headline ?? '',
      items: Array.isArray(restoredCached?.items) ? restoredCached!.items! : [],
      updatedAt: restoredCached?.updatedAt ?? Date.now(),
      availableChannels: this.cachedChannelStatuses,
      error: null,
    };
    if (restoredSig) {
      this.lastLocalSignature = restoredSig;
      if (restoredChannel) {
        this.lastSummarizedSignature = restoredSig;
      }
    }
  }

  get ignoredIds(): ReadonlySet<string> {
    return this.hiddenNativeIds;
  }

  private registerHiddenNativeId(nativeId: string) {
    if (!nativeId || this.hiddenNativeIds.has(nativeId)) return;
    this.hiddenNativeIds.add(nativeId);
    this.opts.discovery.ignoredNativeIds.add(nativeId);
    // Keep most recent 50 IDs persisted
    const arr = [...this.hiddenNativeIds].slice(-50);
    this.opts.store.setSetting('broadcaster_hidden_ids', JSON.stringify(arr));
  }

  private async cleanupLegacyAntigravitySessions(cascadeIds: string[]) {
    if (cascadeIds.length === 0) return;
    try {
      const runner = await getAgentApiRunner(this.opts.antigravityHome);
      const creds = await resolveAntigravityCredentials(runner?.exe, this.opts.antigravityHome);
      if (!creds) return;
      for (const id of cascadeIds) {
        if (this.closed) return;
        await deleteAntigravityConversationRpc(creds, id).catch(() => {});
      }
      this.opts.store.setSetting('broadcaster_ag_cleaned', '1');
    } catch {}
  }

  private clearRecoveryTimer() {
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
  }

  private scheduleRecovery() {
    this.clearRecoveryTimer();
    if (this.closed || !this.enabled) return;
    if (!this.opts.hasActiveViewers()) return;

    const now = Date.now();
    let earliestBackoffWait = Infinity;
    for (const [, until] of this.channelBackoffUntil) {
      if (until > now) {
        earliestBackoffWait = Math.min(earliestBackoffWait, until - now + 250);
      } else {
        earliestBackoffWait = Math.min(earliestBackoffWait, 300);
      }
    }

    let delayMs: number;
    if (earliestBackoffWait < Infinity) {
      delayMs = Math.max(300, Math.min(earliestBackoffWait, 30_000));
    } else if (!this.state.activeChannel) {
      delayMs =
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)];
      this.recoveryAttempt += 1;
    } else {
      return;
    }

    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (this.closed || !this.enabled) return;
      const nowInner = Date.now();
      for (const [prov, until] of this.channelBackoffUntil) {
        if (until <= nowInner) {
          this.channelBackoffUntil.delete(prov);
        }
      }
      void this.evaluate(true, true);
    }, delayMs);
    this.recoveryTimer.unref?.();
  }

  shouldIgnoreWatchedFile(rootDir: string, relativeFilename: string): boolean {
    const full = path.join(rootDir, relativeFilename);
    const norm = full.replace(/\//g, '\\').toLowerCase();
    if (norm.includes('\\broadcaster-sandbox')) return true;
    for (const id of this.hiddenNativeIds) {
      if (norm.includes(`\\${id.toLowerCase()}\\`) || norm.endsWith(`${id.toLowerCase()}.jsonl`)) {
        return true;
      }
    }
    return false;
  }

  getState(): BroadcastState {
    return {
      ...this.state,
      seq: this.seq,
      enabled: this.enabled,
      channelPreference: this.channelPreference,
      availableChannels: this.cachedChannelStatuses,
    };
  }

  async updateSettings(patch: {
    enabled?: boolean;
    channelPreference?: BroadcastChannelChoice;
    locale?: string;
    refresh?: boolean;
  }): Promise<BroadcastState> {
    let forceRun = Boolean(patch.refresh);
    let settingsChanged = false;

    if (patch.refresh) {
      this.evalEpoch += 1;
      this.channelBackoffUntil.clear();
      this.degradedFromPreferred = false;
    }

    if (typeof patch.enabled === 'boolean' && patch.enabled !== this.enabled) {
      this.enabled = patch.enabled;
      this.opts.store.setSetting('broadcaster_enabled', this.enabled ? '1' : '0');
      this.state.enabled = this.enabled;
      this.state.error = null;
      this.evalEpoch += 1;
      settingsChanged = true;
      if (this.enabled) {
        this.channelBackoffUntil.clear();
        this.degradedFromPreferred = false;
        forceRun = true;
      } else {
        this.state.generating = false;
        this.clearRecoveryTimer();
        if (this.cooldownTimer) {
          clearTimeout(this.cooldownTimer);
          this.cooldownTimer = undefined;
        }
      }
    }

    const normalizedPref: BroadcastChannelChoice | undefined =
      patch.channelPreference === 'antigravity' ? 'auto' : patch.channelPreference;
    if (
      normalizedPref &&
      ['auto', 'codex', 'claude'].includes(normalizedPref) &&
      normalizedPref !== this.channelPreference
    ) {
      this.channelPreference = normalizedPref;
      this.opts.store.setSetting('broadcaster_channel_pref', this.channelPreference);
      this.state.channelPreference = this.channelPreference;
      this.state.error = null;
      this.evalEpoch += 1;
      this.channelBackoffUntil.clear();
      this.degradedFromPreferred = false;
      settingsChanged = true;
      forceRun = true;
    }

    if (
      typeof patch.locale === 'string' &&
      ['zh-CN', 'zh-TW', 'en-US', 'ja-JP'].includes(patch.locale) &&
      patch.locale !== this.locale
    ) {
      this.locale = patch.locale;
      this.opts.store.setSetting('broadcaster_locale', this.locale);
      settingsChanged = true;
      forceRun = true;
    }

    if (forceRun) {
      this.recoveryAttempt = 0;
      this.clearRecoveryTimer();
      await this.probeChannels(true);
      this.lastSummarizedSignature = '';
      this.lastLlmCompletedAt = 0;
    } else if (this.lastChannelProbeAt === 0) {
      void this.probeChannels(false).then(() => {
        if (this.enabled && !this.closed) {
          this.notifySessionsChanged({ immediate: false, forceViewerWake: true });
        }
      });
    }

    if (settingsChanged || forceRun) {
      this.emit();
    }

    if (
      this.enabled &&
      (forceRun || settingsChanged || !this.lastLocalSignature || !this.state.activeChannel)
    ) {
      this.notifySessionsChanged({
        immediate: forceRun,
        forceViewerWake: true,
        forceProbe: forceRun,
      });
    }
    return this.getState();
  }

  onViewerConnected() {
    this.recoveryAttempt = 0;
    void this.probeChannels(false).then(() => {
      if (!this.closed) {
        this.notifySessionsChanged({ immediate: false, forceViewerWake: true });
      }
    });
  }

  notifySessionsChanged(opts?: {
    immediate?: boolean;
    forceViewerWake?: boolean;
    forceProbe?: boolean;
  }) {
    if (this.closed) return;
    if (opts?.forceViewerWake) this.pendingForceWake = true;
    if (opts?.forceProbe) this.pendingForceProbe = true;
    const wantImmediate = Boolean(opts?.immediate);

    if (this.debounceTimer) {
      if (wantImmediate && !this.debounceScheduledImmediate) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = undefined;
      } else {
        // Coalesce into existing timer so continuous streaming never starves evaluation
        return;
      }
    }

    this.debounceScheduledImmediate = wantImmediate;
    const delay = wantImmediate ? 40 : 260;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.debounceScheduledImmediate = false;
      void this.evaluate(false, false);
    }, delay);
  }

  close() {
    this.closed = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceScheduledImmediate = false;
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    if (this.activeWindowTimer) clearTimeout(this.activeWindowTimer);
    this.clearRecoveryTimer();
  }

  private emit() {
    if (this.closed) return;
    this.seq += 1;
    this.state.seq = this.seq;
    this.opts.onBroadcast(this.getState());
  }

  private resolveCliExecutable(bin: 'codex' | 'claude'): ResolvedCliExecutable | null {
    const now = Date.now();
    const cached = this.cliResolveCache.get(bin);
    if (cached && now - cached.checkedAt < CLI_PROBE_TTL_MS) {
      return cached.resolved;
    }

    const pathEnv = process.env.PATH || process.env.Path || '';
    const dirs = pathEnv
      .split(path.delimiter)
      .map((d) => d.trim().replace(/^"+|"+$/g, ''))
      .filter(Boolean);

    let resolved: ResolvedCliExecutable | null = null;

    if (process.platform === 'win32') {
      for (const dir of dirs) {
        const directExe = path.join(dir, `${bin}.exe`);
        if (existsSync(directExe)) {
          resolved = { command: directExe, prefixArgs: [] };
          break;
        }

        const cmdCandidate =
          [path.join(dir, `${bin}.cmd`), path.join(dir, `${bin}.CMD`), path.join(dir, `${bin}.bat`)].find(
            (p) => existsSync(p),
          ) ?? '';
        if (!cmdCandidate) continue;

        // Unwrap npm/pnpm .cmd shims to native .exe directly so we NEVER spawn cmd.exe or codex.js (which omits windowsHide)
        if (bin === 'claude') {
          const nativeClaude = path.join(
            dir,
            'node_modules',
            '@anthropic-ai',
            'claude-code',
            'bin',
            'claude.exe',
          );
          if (existsSync(nativeClaude)) {
            resolved = { command: nativeClaude, prefixArgs: [] };
            break;
          }
        }

        const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
          const rawCmd = readFileSync(cmdCandidate, 'utf8');
          if (bin === 'claude') {
            const claudeMatch = rawCmd.match(/([^\s"']*claude\.exe)/i);
            if (claudeMatch) {
              const rel = claudeMatch[1].replace(/%~dp0|%dp0%/gi, `${dir}${path.sep}`);
              const norm = path.normalize(rel);
              if (existsSync(norm)) {
                resolved = { command: norm, prefixArgs: [] };
                break;
              }
            }
          } else if (bin === 'codex') {
            const jsMatch = rawCmd.match(/([^\r\n"']*@openai[\\/]codex[\\/]bin[\\/]codex\.js)/i);
            if (jsMatch) {
              const rawJs = jsMatch[1].replace(/%~dp0|%dp0%/gi, `${dir}${path.sep}`);
              const codexJsPath = path.normalize(rawJs);
              const codexPkgDir = path.resolve(path.dirname(codexJsPath), '..');
              const triple =
                process.arch === 'arm64'
                  ? 'aarch64-pc-windows-msvc'
                  : 'x86_64-pc-windows-msvc';
              const pkgShort =
                process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
              const candidateExes = [
                path.join(codexPkgDir, 'vendor', triple, 'bin', 'codex.exe'),
                path.resolve(codexPkgDir, '..', pkgShort, 'vendor', triple, 'bin', 'codex.exe'),
              ];
              // Also handle pnpm virtual store layout: @openai+codex@X -> @openai+codex@X-win32-x64
              const pnpmStoreDir = path.resolve(codexPkgDir, '..', '..', '..');
              const pnpmEntryName = path.basename(pnpmStoreDir);
              if (pnpmEntryName.startsWith('@openai+codex@')) {
                const suffix = process.arch === 'arm64' ? '-win32-arm64' : '-win32-x64';
                candidateExes.push(
                  path.resolve(
                    pnpmStoreDir,
                    '..',
                    `${pnpmEntryName}${suffix}`,
                    'node_modules',
                    '@openai',
                    'codex',
                    'vendor',
                    triple,
                    'bin',
                    'codex.exe',
                  ),
                );
                candidateExes.push(
                  path.resolve(
                    pnpmStoreDir,
                    '..',
                    `${pnpmEntryName}${suffix}`,
                    'node_modules',
                    '@openai',
                    pkgShort,
                    'vendor',
                    triple,
                    'bin',
                    'codex.exe',
                  ),
                );
              }
              const hitExe = candidateExes.find((p) => existsSync(p));
              if (hitExe) {
                resolved = {
                  command: hitExe,
                  prefixArgs: [],
                  envPatch: { CODEX_MANAGED_PACKAGE_ROOT: codexPkgDir },
                };
                break;
              }
            }
          }
        } catch {}

        // Fallback to cmd.exe wrapper (e.g., synthetic mock .cmd in isolated tests)
        resolved = {
          command: 'cmd.exe',
          prefixArgs: ['/d', '/s', '/c', cmdCandidate],
        };
        break;
      }
    } else {
      for (const dir of dirs) {
        const candidate = path.join(dir, bin);
        if (existsSync(candidate)) {
          resolved = { command: candidate, prefixArgs: [] };
          break;
        }
      }
    }

    this.cliResolveCache.set(bin, { resolved, checkedAt: now });
    return resolved;
  }

  private checkCliAvailable(bin: 'codex' | 'claude'): boolean {
    return this.resolveCliExecutable(bin) !== null;
  }

  private resolveDirectCodexHttpConfig(): { baseUrl: string; apiKey: string; defaultModel: string } | null {
    try {
      const authPath = path.join(this.opts.codexHome, 'auth.json');
      const cfgPath = path.join(this.opts.codexHome, 'config.toml');
      const auth = existsSync(authPath) ? JSON.parse(readFileSync(authPath, 'utf8')) : {};
      const rawCfg = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '';

      const defaultModel = rawCfg.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1]?.trim() || '';
      const activeProv = rawCfg.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1]?.trim() || '';

      let baseUrl = 'https://api.openai.com';
      let envKeyName = '';
      if (activeProv) {
        const escaped = activeProv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const secMatch = rawCfg.match(
          new RegExp(`\\[model_providers\\.${escaped}\\]([\\s\\S]*?)(?=\\n\\[|$)`),
        );
        const sec = secMatch?.[1] || '';
        const parsedBase = sec.match(/^\s*base_url\s*=\s*"([^"]+)"/m)?.[1]?.trim();
        if (parsedBase) baseUrl = parsedBase;
        envKeyName = sec.match(/^\s*env_key\s*=\s*"([^"]+)"/m)?.[1]?.trim() || '';
      }

      const apiKey =
        (envKeyName && process.env[envKeyName]?.trim()) ||
        (typeof auth?.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY.trim() : '') ||
        '';
      if (!apiKey) return null;

      return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, defaultModel };
    } catch {
      return null;
    }
  }

  private pickCodexFastModel(): CodexFastModel | null {
    const authExists = existsSync(path.join(this.opts.codexHome, 'auth.json'));
    const cfgPath = path.join(this.opts.codexHome, 'config.toml');
    const cfgExists = existsSync(cfgPath);
    if (!authExists && !cfgExists) return null;

    const cachePath = path.join(this.opts.codexHome, 'models_cache.json');
    try {
      if (existsSync(cachePath)) {
        const st = statSync(cachePath);
        if (this.codexCacheMemo && this.codexCacheMemo.mtimeMs === st.mtimeMs) {
          return this.codexCacheMemo.model;
        }
        const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
        const list: any[] = Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed)
            ? parsed
            : [];

        const candidates: Array<
          CodexFastModel & { familyTier: number; version: number; effortRank: number }
        > = [];

        for (const m of list) {
          if (m?.visibility === 'hide') continue;
          const slug = String(m?.slug ?? m?.id ?? '').trim();
          if (!slug) continue;
          const lower = slug.toLowerCase();
          if (
            lower.includes('audio') ||
            lower.includes('realtime') ||
            lower.includes('reserve') ||
            lower.includes('embedding')
          ) {
            continue;
          }

          let familyTier = 4;
          if (lower.includes('luna')) {
            familyTier = 1;
          } else if (lower.includes('terra')) {
            familyTier = 2;
          } else if (
            lower.includes('spark') ||
            lower.includes('mini') ||
            lower.includes('nano') ||
            lower.includes('flash')
          ) {
            familyTier = 3;
          } else if (lower.includes('pro')) {
            familyTier = 5;
          }

          const rawEfforts: string[] = Array.isArray(m?.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((r: any) => String(typeof r === 'string' ? r : r?.effort ?? '').toLowerCase())
                .filter(Boolean)
            : [];

          let effort = 'low';
          let effortRank = 2;
          if (rawEfforts.includes('none')) {
            effort = 'none';
            effortRank = 0;
          } else if (rawEfforts.includes('minimal')) {
            effort = 'minimal';
            effortRank = 1;
          } else if (rawEfforts.includes('low')) {
            effort = 'low';
            effortRank = 2;
          } else if (rawEfforts[0]) {
            effort = rawEfforts[0];
            effortRank = 3;
          }

          const displayName = String(m?.display_name ?? slug).trim();
          const effortLabel = effort === 'none' ? 'None' : effort === 'minimal' ? 'Minimal' : 'Low';
          candidates.push({
            slug,
            label: `${displayName} (${effortLabel})`,
            effort,
            familyTier,
            version: parseVersionScore(slug),
            effortRank,
          });
        }

        if (candidates.length > 0) {
          candidates.sort(
            (a, b) =>
              a.familyTier - b.familyTier ||
              b.version - a.version ||
              a.effortRank - b.effortRank,
          );
          const winner = {
            slug: candidates[0].slug,
            label: candidates[0].label,
            effort: candidates[0].effort,
          };
          this.codexCacheMemo = { mtimeMs: st.mtimeMs, model: winner };
          return winner;
        }
      }
    } catch {}

    // Fallback to configured model in config.toml without hardcoding version numbers
    try {
      if (cfgExists) {
        const raw = readFileSync(cfgPath, 'utf8');
        const m = raw.match(/^model\s*=\s*"([^"]+)"/m);
        const slug = m?.[1]?.trim() || '';
        return {
          slug,
          label: slug ? `${slug} (Low)` : 'Codex Default (Low)',
          effort: 'low',
        };
      }
    } catch {}

    return {
      slug: '',
      label: 'Codex Fast (Low)',
      effort: 'low',
    };
  }

  async probeChannels(force = false): Promise<BroadcastChannelStatus[]> {
    const now = Date.now();
    if (!force && now - this.lastChannelProbeAt < 20_000) {
      return this.cachedChannelStatuses;
    }
    if (!force && this.inFlightProbe) {
      return this.inFlightProbe;
    }
    if (force) {
      this.cliResolveCache.clear();
    }

    const inner = async (): Promise<BroadcastChannelStatus[]> => {
      // Zero-subprocess probe: pure fs/config checks only (never spawns where.exe or Antigravity Hub)
      // 1. Codex probe (Direct in-process HTTP API or native codex.exe)
      let codexModel: CodexFastModel | null = null;
      const hasCodexHome =
        existsSync(path.join(this.opts.codexHome, 'auth.json')) ||
        existsSync(path.join(this.opts.codexHome, 'config.toml'));
      const hasDirectHttp = this.resolveDirectCodexHttpConfig() !== null;
      if (hasCodexHome && (hasDirectHttp || this.checkCliAvailable('codex'))) {
        codexModel = this.pickCodexFastModel();
      }

      // 2. Claude probe
      let claudeAvailable = false;
      const hasClaudeHome =
        existsSync(path.join(this.opts.claudeHome, '.credentials.json')) ||
        existsSync(path.join(this.opts.claudeHome, 'settings.json')) ||
        existsSync(path.join(this.opts.claudeHome, 'config.json'));
      if (hasClaudeHome && this.checkCliAvailable('claude')) {
        claudeAvailable = true;
      }

      this.cachedChannelStatuses = [
        {
          provider: 'codex',
          available: Boolean(codexModel),
          model: codexModel?.label ?? null,
        },
        {
          provider: 'claude',
          available: claudeAvailable,
          model: claudeAvailable ? this.lastResolvedClaudeModel : null,
        },
      ];
      this.state.availableChannels = this.cachedChannelStatuses;
      this.lastChannelProbeAt = Date.now();
      return this.cachedChannelStatuses;
    };

    const run = withHardTimeout(inner(), 15_000, 'Channel probe').catch(
      () => this.cachedChannelStatuses,
    );

    this.inFlightProbe = run;
    try {
      return await run;
    } finally {
      if (this.inFlightProbe === run) {
        this.inFlightProbe = undefined;
      }
    }
  }

  private scheduleActiveWindowExpiry(delayMs: number) {
    if (this.activeWindowTimer) {
      clearTimeout(this.activeWindowTimer);
      this.activeWindowTimer = undefined;
    }
    if (this.closed || delayMs <= 0 || !Number.isFinite(delayMs)) return;
    this.activeWindowTimer = setTimeout(() => {
      this.activeWindowTimer = undefined;
      if (!this.closed) {
        this.notifySessionsChanged({ immediate: false });
      }
    }, Math.max(250, Math.min(delayMs, 95_000)));
    this.activeWindowTimer.unref?.();
  }

  private selectTargetSessions(): {
    mode: 'active' | 'recent_completed' | 'idle';
    targets: SessionView[];
    nextWindowExpiryMs: number | null;
  } {
    const all = this.opts
      .getViews()
      .filter((s) => !s.archived && !this.hiddenNativeIds.has(s.nativeId))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.order - b.order);

    if (all.length === 0) {
      return { mode: 'idle', targets: [], nextWindowExpiryMs: null };
    }

    const now = Date.now();
    let nextWindowExpiryMs: number | null = null;
    const active = all.filter((s) => {
      if (
        s.execution === 'WAITING_APPROVAL' ||
        s.execution === 'WAITING_INPUT' ||
        s.execution === 'RUNNING' ||
        s.activity?.label === '近期有输出'
      ) {
        return true;
      }
      if (s.execution === 'UNKNOWN') {
        const age = now - s.updatedAt;
        if (
          s.stateReason === '已观测任务开始，尚无当前运行端证据' &&
          age >= 0 &&
          age < CODEX_TASK_STARTED_WINDOW_MS
        ) {
          const rem = CODEX_TASK_STARTED_WINDOW_MS - age + 200;
          nextWindowExpiryMs =
            nextWindowExpiryMs === null ? rem : Math.min(nextWindowExpiryMs, rem);
          return true;
        }
        if (
          (!s.activity || s.updatedAt > s.activity.observedAt + 500) &&
          s.updatedAt > this.startedAt &&
          age >= 0 &&
          age < 30_000
        ) {
          const rem = 30_000 - age + 200;
          nextWindowExpiryMs =
            nextWindowExpiryMs === null ? rem : Math.min(nextWindowExpiryMs, rem);
          return true;
        }
      }
      return false;
    });

    if (active.length > 0) {
      const rank = (s: SessionView) => {
        if (s.execution === 'WAITING_APPROVAL') return 0;
        if (s.execution === 'WAITING_INPUT') return 1;
        if (s.execution === 'RUNNING') return 2;
        return 3;
      };
      active.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
      return { mode: 'active', targets: active.slice(0, 4), nextWindowExpiryMs };
    }

    // No active tasks: keep bar populated with up to 2 recent distinct-project tasks so periodic cron jobs don't crowd out real work
    const recentTargets: SessionView[] = [];
    const seenProjectKeys = new Set<string>();
    for (const s of all) {
      const projKey = (s.cwd || '').trim().toLowerCase() || s.id;
      if (seenProjectKeys.has(projKey)) continue;
      seenProjectKeys.add(projKey);
      recentTargets.push(s);
      if (recentTargets.length >= 2) break;
    }
    if (recentTargets.length < 2) {
      for (const s of all) {
        if (!recentTargets.some((r) => r.id === s.id)) {
          recentTargets.push(s);
          if (recentTargets.length >= 2) break;
        }
      }
    }
    return {
      mode: 'recent_completed',
      targets: recentTargets,
      nextWindowExpiryMs: null,
    };
  }

  private async buildSessionDigest(
    view: SessionView,
    shortKey: string,
    mode: 'active' | 'recent_completed',
  ): Promise<SessionDigest> {
    const nativeSession: NativeSession | undefined = this.opts.discovery.sessions.get(view.id);
    let recentItems: DisplayEvent[] = [];
    if (nativeSession && nativeSession.files.length > 0) {
      const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
        const page = await this.opts.events.page(nativeSession, undefined, 12);
        recentItems = page.items;
      } catch {}
    }

    let goal = '';
    const recentSteps: string[] = [];
    let latestAssistantText = '';
    let latestToolLabel = '';

    for (let i = recentItems.length - 1; i >= 0; i--) {
      const ev = recentItems[i];
      if (!ev || !ev.text || ev.role === 'notice') continue;
      if (!goal && ev.role === 'user') {
        goal = cleanSnippet(ev.text, 90);
      }
      if (recentSteps.length < 3 && (ev.role === 'assistant' || ev.role === 'tool')) {
        if (ev.role === 'tool') {
          const label = cleanSnippet(ev.label || '工具', 36);
          const detail = cleanSnippet(ev.text, 70);
          if (!latestToolLabel) latestToolLabel = label;
          recentSteps.unshift(`[工具:${label}] ${detail}`);
        } else {
          const snippet = cleanSnippet(ev.text, 100);
          if (!latestAssistantText && snippet) latestAssistantText = snippet;
          if (snippet) recentSteps.unshift(`[回复] ${snippet}`);
        }
      }
    }

    const projectName = resolveProjectShortName(view.cwd);
    let fallbackSummary = '';
    if (view.execution === 'WAITING_APPROVAL' || view.execution === 'WAITING_INPUT') {
      fallbackSummary = cleanSnippet(latestAssistantText || view.stateReason, 44);
    } else if (mode === 'recent_completed') {
      fallbackSummary = cleanSnippet(latestAssistantText || goal || view.title, 44);
    } else {
      fallbackSummary = cleanSnippet(
        latestAssistantText ||
          (latestToolLabel ? `正在执行 ${latestToolLabel}` : '') ||
          goal ||
          view.stateReason,
        44,
      );
    }

    return {
      shortKey,
      sessionId: view.id,
      provider: view.provider,
      title: cleanSnippet(view.title, 48) || view.title,
      projectName,
      execution: view.execution,
      stateReason: view.stateReason,
      updatedAt: view.updatedAt,
      goal: goal || cleanSnippet(view.title, 70),
      recentSteps,
      fallbackSummary: fallbackSummary || view.stateReason,
    };
  }

  private buildDeterministicHeadline(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): string {
    if (digests.length === 0) return '';
    const parts = digests.slice(0, 2).map((d) => {
      const tag = d.projectName || d.title.slice(0, 14);
      return `${tag}：${d.fallbackSummary}`;
    });
    const joined = parts.join('；');
    return joined.length > 78 ? `${joined.slice(0, 78)}…` : joined;
  }

  private hasRunnableChannel(now = Date.now()): boolean {
    for (const provider of this.getOrderedChannels()) {
      const backoff = this.channelBackoffUntil.get(provider) ?? 0;
      if (backoff > now) continue;
      const status = this.cachedChannelStatuses.find((c) => c.provider === provider);
      if (status?.available) return true;
    }
    return false;
  }

  private async evaluate(forceViewerWake = false, forceProbe = false) {
    if (this.closed) return;

    // Do not wipe restored cached broadcast state before initial session discovery finishes
    if (this.opts.isInitialized && !this.opts.isInitialized()) {
      if (forceViewerWake) this.pendingForceWake = true;
      if (forceProbe) this.pendingForceProbe = true;
      return;
    }

    if (this.inFlight) {
      if (this.inFlightStartedAt > 0 && Date.now() - this.inFlightStartedAt > IN_FLIGHT_WATCHDOG_MS) {
        this.inFlight = false;
        this.inFlightStartedAt = 0;
        this.state.generating = false;
        this.evalEpoch += 1;
      } else {
        this.pendingEvaluate = true;
        if (forceViewerWake) this.pendingForceWake = true;
        if (forceProbe) this.pendingForceProbe = true;
        return;
      }
    }

    const effectiveForceWake = forceViewerWake || this.pendingForceWake;
    const effectiveForceProbe = forceProbe || this.pendingForceProbe;
    this.pendingForceWake = false;
    this.pendingForceProbe = false;

    const { mode, targets, nextWindowExpiryMs } = this.selectTargetSessions();
    if (nextWindowExpiryMs !== null) {
      this.scheduleActiveWindowExpiry(nextWindowExpiryMs);
    } else if (this.activeWindowTimer) {
      clearTimeout(this.activeWindowTimer);
      this.activeWindowTimer = undefined;
    }

    if (mode === 'idle' || targets.length === 0) {
      this.clearRecoveryTimer();
      this.lastLocalSignature = '';
      this.lastSummarizedSignature = '';
      this.lastMilestoneSignature = '';
      const changed =
        this.state.mode !== 'idle' ||
        this.state.items.length > 0 ||
        this.state.generating ||
        Boolean(this.state.headline);
      this.state = {
        ...this.state,
        generating: false,
        mode: 'idle',
        headline: '',
        items: [],
        updatedAt: Date.now(),
      };
      if (changed) this.emit();
      return;
    }

    const digests = await Promise.all(
      targets.map((v, idx) => this.buildSessionDigest(v, `s${idx + 1}`, mode)),
    );

    const signaturePayload = {
      mode,
      locale: this.locale,
      pref: this.channelPreference,
      items: digests.map((d) => [
        d.sessionId,
        d.execution,
        d.stateReason,
        d.goal,
        d.recentSteps.join('|'),
      ]),
    };
    const digestSignature = hash(JSON.stringify(signaturePayload));
    const milestoneSignature = hash(
      JSON.stringify({
        mode,
        items: digests.map((d) => [d.sessionId, d.execution]),
      }),
    );

    // Reflect instant deterministic local data immediately when digest changes
    if (digestSignature !== this.lastLocalSignature) {
      const prevMap = new Map(this.state.items.map((it) => [it.sessionId, it]));
      const nextItems: BroadcastItem[] = digests.map((d) => {
        const prev = prevMap.get(d.sessionId);
        // Preserve previous LLM summary briefly while running unless status changed
        const keepPrev =
          prev &&
          prev.execution === d.execution &&
          this.state.mode === mode &&
          Boolean(this.state.activeChannel);
        return {
          sessionId: d.sessionId,
          provider: d.provider,
          sessionTitle: d.title,
          projectName: d.projectName,
          execution: d.execution,
          summary: keepPrev ? prev.summary : d.fallbackSummary,
          updatedAt: d.updatedAt,
        };
      });

      const needsInstantHeadline =
        !this.state.headline ||
        this.state.mode !== mode ||
        milestoneSignature !== this.lastMilestoneSignature ||
        !this.state.activeChannel;
      this.state = {
        ...this.state,
        mode,
        headline: needsInstantHeadline
          ? this.buildDeterministicHeadline(mode, digests)
          : this.state.headline,
        items: nextItems,
        updatedAt: Date.now(),
      };
      this.lastLocalSignature = digestSignature;
      this.emit();
    }

    // Skip LLM call if paused, already summarized on preferred channel, or no UI viewers connected
    if (!this.enabled) {
      this.clearRecoveryTimer();
      return;
    }
    const needsLlm =
      digestSignature !== this.lastSummarizedSignature || this.degradedFromPreferred;
    if (!needsLlm) {
      this.clearRecoveryTimer();
      return;
    }
    if (!effectiveForceWake && !this.opts.hasActiveViewers()) return;

    const elapsed = Date.now() - this.lastLlmCompletedAt;
    if (this.lastLlmCompletedAt > 0 && elapsed < RUNNING_COOLDOWN_MS) {
      if (!this.cooldownTimer) {
        const waitMs = Math.max(250, RUNNING_COOLDOWN_MS - elapsed);
        this.cooldownTimer = setTimeout(() => {
          this.cooldownTimer = undefined;
          void this.evaluate(false, false);
        }, waitMs);
        this.cooldownTimer.unref?.();
      }
      return;
    }

    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = undefined;
    }

    this.inFlight = true;
    this.inFlightStartedAt = Date.now();
    const runEpoch = ++this.evalEpoch;
    let emittedGenerating = false;

    try {
      await this.probeChannels(effectiveForceProbe);
      if (runEpoch !== this.evalEpoch || !this.enabled || this.closed) {
        return;
      }

      if (!this.hasRunnableChannel()) {
        this.lastMilestoneSignature = milestoneSignature;
        if (this.state.activeChannel !== null || this.state.generating) {
          this.state = {
            ...this.state,
            activeChannel: null,
            activeModel: null,
            generating: false,
            mode,
            headline: this.buildDeterministicHeadline(mode, digests),
            items: digests.map((d) => ({
              sessionId: d.sessionId,
              provider: d.provider,
              sessionTitle: d.title,
              projectName: d.projectName,
              execution: d.execution,
              summary: d.fallbackSummary,
              updatedAt: d.updatedAt,
            })),
            updatedAt: Date.now(),
            availableChannels: this.cachedChannelStatuses,
          };
          this.emit();
        }
        this.scheduleRecovery();
        return;
      }

      this.state.generating = true;
      emittedGenerating = true;
      this.emit();

      const llmRes = await this.invokeWithFallback(mode, digests);
      if (runEpoch !== this.evalEpoch || !this.enabled || this.closed) {
        this.state.generating = false;
        return;
      }

      if (llmRes) {
        const itemSummaryMap = new Map<string, string>();
        for (const it of llmRes.items) {
          if (it.id && it.summary) {
            itemSummaryMap.set(it.id, it.summary);
          }
        }

        const refinedItems: BroadcastItem[] = digests.map((d) => ({
          sessionId: d.sessionId,
          provider: d.provider,
          sessionTitle: d.title,
          projectName: d.projectName,
          execution: d.execution,
          summary:
            itemSummaryMap.get(d.shortKey) ||
            itemSummaryMap.get(d.sessionId) ||
            d.fallbackSummary,
          updatedAt: d.updatedAt,
        }));

        this.state = {
          ...this.state,
          activeChannel: llmRes.provider,
          activeModel: llmRes.modelLabel,
          generating: false,
          mode,
          headline: llmRes.headline || this.buildDeterministicHeadline(mode, digests),
          items: refinedItems,
          updatedAt: Date.now(),
          availableChannels: this.cachedChannelStatuses,
          error: null,
        };
        this.lastSummarizedSignature = digestSignature;
        this.lastLocalSignature = digestSignature;
        this.lastMilestoneSignature = milestoneSignature;
        this.lastLlmCompletedAt = Date.now();
        this.degradedFromPreferred = llmRes.degraded;
        this.recoveryAttempt = 0;

        this.opts.store.setSetting(
          'broadcaster_cached_state',
          JSON.stringify({
            signature: digestSignature,
            state: {
              activeChannel: this.state.activeChannel,
              activeModel: this.state.activeModel,
              mode: this.state.mode,
              headline: this.state.headline,
              items: this.state.items,
              updatedAt: this.state.updatedAt,
            },
          }),
        );

        if (this.degradedFromPreferred) {
          this.scheduleRecovery();
        } else {
          this.clearRecoveryTimer();
        }
      } else {
        // Do NOT lock lastSummarizedSignature when LLM channels failed — degrade cleanly and schedule auto-recovery
        this.state = {
          ...this.state,
          activeChannel: null,
          activeModel: null,
          generating: false,
          mode,
          headline: this.buildDeterministicHeadline(mode, digests),
          items: digests.map((d) => ({
            sessionId: d.sessionId,
            provider: d.provider,
            sessionTitle: d.title,
            projectName: d.projectName,
            execution: d.execution,
            summary: d.fallbackSummary,
            updatedAt: d.updatedAt,
          })),
          updatedAt: Date.now(),
          availableChannels: this.cachedChannelStatuses,
        };
        this.lastMilestoneSignature = milestoneSignature;
        this.scheduleRecovery();
      }
    } catch (err) {
      this.state.generating = false;
      this.state.error = (err as Error).message || null;
      this.scheduleRecovery();
    } finally {
      this.inFlight = false;
      this.inFlightStartedAt = 0;
      if (emittedGenerating) {
        this.emit();
      }
      if (this.pendingEvaluate && !this.closed) {
        this.pendingEvaluate = false;
        this.notifySessionsChanged({
          immediate: false,
          forceViewerWake: this.pendingForceWake,
          forceProbe: this.pendingForceProbe,
        });
      }
    }
  }

  private buildBroadcastSystemPrompt(): string {
    return 'You are the live status bar summarizer for Agent Board, a developer session dashboard. Summarize the provided JSON task snapshot into a single-line raw JSON object {"headline":"...","items":[{"id":"s1","summary":"..."}]} in the requested language. Never call tools, never output markdown fences or extra text.';
  }

  private buildBroadcastPrompt(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): string {
    const langName =
      this.locale === 'en-US'
        ? 'English'
        : this.locale === 'ja-JP'
          ? '日本語'
          : this.locale === 'zh-TW'
            ? '繁體中文'
            : '简体中文';

    const compactPayload = digests.map((d) => ({
      id: d.shortKey,
      project: d.projectName || d.title.slice(0, 18),
      status: d.execution,
      goal: d.goal,
      recent: d.recentSteps,
    }));

    const modeRule =
      mode === 'active'
        ? '当前为【活跃任务实况模式】：精炼播报各会话正在做什么；若有 WAITING_APPROVAL 或 WAITING_INPUT，必须在 headline 最前面醒目提醒用户确认或回答。'
        : '当前为【空闲常驻复盘模式】：所有会话均已暂停或完成，请精炼概括这 1~2 个最近完成任务的核心成果摘要。';

    return `语言：${langName}
${modeRule}
输出格式：{"headline":"全局一句话播报（<=44字，自然紧凑，点出项目名与核心动作/成果）","items":[{"id":"s1","summary":"该会话一句话进展或成果（<=24字动宾短语）"}]}
快照数据：${JSON.stringify(compactPayload)}`;
  }

  private parseModelJsonOutput(
    raw: string,
  ): { headline: string; items: Array<{ id: string; summary: string }> } | null {
    if (!raw || typeof raw !== 'string') return null;
    const stripped = raw
      .replace(/```(?:json)?/gi, '')
      .replace(/```/g, '')
      .trim();
    if (!stripped) return null;

    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
        const parsed = JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
        const headline =
          typeof parsed?.headline === 'string'
            ? parsed.headline.replace(/\s+/g, ' ').trim().slice(0, 96)
            : '';
        const items: Array<{ id: string; summary: string }> = Array.isArray(parsed?.items)
          ? parsed.items
              .filter((x: any) => x && typeof x.id === 'string' && typeof x.summary === 'string')
              .map((x: any) => ({
                id: String(x.id).trim(),
                summary: String(x.summary).replace(/\s+/g, ' ').trim().slice(0, 56),
              }))
          : [];
        if (headline || items.length > 0) {
          return { headline, items };
        }
      } catch {}
    }

    // Graceful single-line plain text fallback if model omitted JSON braces
    const singleLine = stripped.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (singleLine && singleLine.length <= 120 && !singleLine.startsWith('<')) {
      return { headline: singleLine.slice(0, 90), items: [] };
    }
    return null;
  }

  private getOrderedChannels(): Provider[] {
    // Silent headless CLI channels only (never Antigravity Hub, which pops up OS notifications)
    const defaultOrder: Provider[] = ['codex', 'claude'];
    if (this.channelPreference === 'auto' || this.channelPreference === 'antigravity') {
      return defaultOrder;
    }
    return [
      this.channelPreference,
      ...defaultOrder.filter((p) => p !== this.channelPreference),
    ];
  }

  private async invokeWithFallback(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): Promise<{
    provider: Provider;
    modelLabel: string;
    headline: string;
    items: Array<{ id: string; summary: string }>;
    degraded: boolean;
  } | null> {
    const now = Date.now();
    const order = this.getOrderedChannels();
    let skippedPreferred = false;

    for (const provider of order) {
      const backoff = this.channelBackoffUntil.get(provider) ?? 0;
      if (backoff > now) {
        skippedPreferred = true;
        continue;
      }

      const status = this.cachedChannelStatuses.find((c) => c.provider === provider);
      if (!status?.available) continue;

      const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
        let res: {
          provider: Provider;
          modelLabel: string;
          headline: string;
          items: Array<{ id: string; summary: string }>;
        } | null = null;

        if (provider === 'codex') {
          res = await withHardTimeout(
            this.runCodexBroadcast(mode, digests),
            20_000,
            'Codex broadcast',
          );
        } else if (provider === 'claude') {
          res = await withHardTimeout(
            this.runClaudeBroadcast(mode, digests),
            20_000,
            'Claude broadcast',
          );
        }

        if (res) {
          this.channelBackoffUntil.delete(provider);
          return {
            ...res,
            degraded: skippedPreferred,
          };
        }
        skippedPreferred = true;
        this.channelBackoffUntil.set(provider, Date.now() + backoffMs);
      } catch {
        skippedPreferred = true;
        this.channelBackoffUntil.set(provider, Date.now() + backoffMs);
      }
    }

    this.recoveryAttempt += 1;
    return null;
  }

  /**
   * Prepare an isolated minimal CODEX_HOME inside broadcaster-sandbox so `codex exec`
   * preserves user auth and custom `[model_providers.*]` endpoints while stripping all
   * `mcp_servers`, `plugins`, and `notify` hooks (zero OS notifications, ~3s runtime).
   */
  private ensureMinimalCodexHome(): string {
    try {
      mkdirSync(this.minimalCodexHome, { recursive: true });
      const srcAuth = path.join(this.opts.codexHome, 'auth.json');
      const srcCfg = path.join(this.opts.codexHome, 'config.toml');
      const authStat = existsSync(srcAuth) ? statSync(srcAuth) : null;
      const cfgStat = existsSync(srcCfg) ? statSync(srcCfg) : null;
      const sig = `${authStat?.mtimeMs ?? 0}:${authStat?.size ?? 0}|${cfgStat?.mtimeMs ?? 0}:${cfgStat?.size ?? 0}`;
      if (sig === this.minimalCodexSyncSig) {
        return this.minimalCodexHome;
      }

      const dstAuth = path.join(this.minimalCodexHome, 'auth.json');
      if (authStat) {
        copyFileSync(srcAuth, dstAuth);
      } else if (existsSync(dstAuth)) {
        const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
          unlinkSync(dstAuth);
        } catch {}
      }

      const headerLines: string[] = [
        'approval_policy = "never"',
        'windows_wsl_setup_acknowledged = true',
      ];
      const providerBlocks: string[] = [];
      let hasWindowsSection = false;
      if (cfgStat) {
        const raw = readFileSync(srcCfg, 'utf8');
        for (const key of ['model_provider', 'model', 'http_proxy', 'https_proxy', 'no_proxy']) {
          const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm');
          const m = raw.match(re);
          if (m) {
            headerLines.push(`${key} = "${m[1]}"`);
          }
        }
        let keepSection = false;
        for (const line of raw.split(/\r?\n/)) {
          const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
          if (sec) {
            const secName = sec[1].trim();
            keepSection = secName.startsWith('model_providers.') || secName === 'windows';
            if (secName === 'windows') hasWindowsSection = true;
          }
          if (keepSection) {
            providerBlocks.push(line);
          }
        }
      }
      if (!hasWindowsSection && process.platform === 'win32') {
        providerBlocks.push('[windows]', 'sandbox = "unelevated"');
      }

      const minimalToml =
        headerLines.join('\n') +
        (providerBlocks.length > 0 ? `\n\n${providerBlocks.join('\n')}\n` : '\n');
      writeFileSync(path.join(this.minimalCodexHome, 'config.toml'), minimalToml, 'utf8');
      this.minimalCodexSyncSig = sig;
      return this.minimalCodexHome;
    } catch {
      return this.opts.codexHome;
    }
  }

  private async tryDirectCodexHttpBroadcast(
    prompt: string,
    fastModel: CodexFastModel,
  ): Promise<{ rawText: string; modelLabel: string } | null> {
    const httpCfg = this.resolveDirectCodexHttpConfig();
    if (!httpCfg) return null;

    const endpoint = httpCfg.baseUrl.endsWith('/v1')
      ? `${httpCfg.baseUrl}/responses`
      : `${httpCfg.baseUrl}/v1/responses`;

    const callOnce = async (modelId: string, effort: string): Promise<string> => {
      const body: Record<string, unknown> = {
        model: modelId,
        input: prompt,
      };
      if (effort && effort !== 'none') {
        body.reasoning = { effort };
      }
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${httpCfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(14_000),
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${text.slice(0, 240)}`);
      }
      const data = JSON.parse(text);
      if (typeof data?.output_text === 'string' && data.output_text.trim()) {
        return data.output_text.trim();
      }
      if (Array.isArray(data?.output)) {
        const chunks: string[] = [];
        for (const item of data.output) {
          if (Array.isArray(item?.content)) {
            for (const c of item.content) {
              if (typeof c?.text === 'string' && c.text.trim()) {
                chunks.push(c.text.trim());
              }
            }
          }
        }
        if (chunks.length > 0) return chunks.join('\n');
      }
      return '';
    };

    const primaryModel = fastModel.slug || httpCfg.defaultModel;
    if (!primaryModel) return null;

    try {
      const rawText = await callOnce(primaryModel, fastModel.effort);
      if (rawText) {
        return { rawText, modelLabel: fastModel.label };
      }
    } catch (err) {
      if (
        httpCfg.defaultModel &&
        httpCfg.defaultModel !== primaryModel &&
        /model_not_found|not supported|does not exist/i.test((err as Error).message || '')
      ) {
        const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
          const rawText = await callOnce(httpCfg.defaultModel, 'low');
          if (rawText) {
            return { rawText, modelLabel: `${httpCfg.defaultModel} (Low)` };
          }
        } catch {}
      }
    }
    return null;
  }

  private async runCodexOnce(
    prompt: string,
    codexHomeDir: string,
    modelSlug: string,
    effort: string,
  ): Promise<string> {
    const resolved = this.resolveCliExecutable('codex');
    if (!resolved) throw new Error('Codex CLI unavailable');

    const outFile = path.join(this.sandboxDir, `codex-broadcast-${randomUUID()}.txt`);
    const cliArgs: string[] = [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-rules',
      '-s',
      'read-only',
      '-c',
      `model_reasoning_effort="${effort}"`,
    ];
    if (modelSlug) {
      cliArgs.push('-m', modelSlug);
    }
    cliArgs.push('-o', outFile, '-');

    try {
      const { stdout } = await runProcessWithTimeout({
        command: resolved.command,
        args: [...resolved.prefixArgs, ...cliArgs],
        cwd: this.sandboxDir,
        shell: false,
        stdinText: prompt,
        timeoutMs: 16_000,
        timeoutLabel: 'Codex broadcaster timeout',
        allowNonZeroWithOutput: () => existsSync(outFile),
        env: {
          ...process.env,
          ...resolved.envPatch,
          CODEX_HOME: codexHomeDir,
        },
      });
      return existsSync(outFile) ? readFileSync(outFile, 'utf8') : stdout;
    } finally {
      const backoffMs = Math.max(
        CHANNEL_BACKOFF_MS,
        RECOVERY_DELAYS_MS[Math.min(this.recoveryAttempt, RECOVERY_DELAYS_MS.length - 1)],
      );
      try {
        if (existsSync(outFile)) unlinkSync(outFile);
      } catch {}
    }
  }

  private async runCodexBroadcast(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): Promise<{
    provider: Provider;
    modelLabel: string;
    headline: string;
    items: Array<{ id: string; summary: string }>;
  } | null> {
    const fastModel = this.pickCodexFastModel();
    if (!fastModel) throw new Error('Codex fast model unavailable');

    const prompt = `${this.buildBroadcastSystemPrompt()}\n${this.buildBroadcastPrompt(mode, digests)}`;

    // 1. Prefer pure in-process HTTP fetch (0 child processes, 0 console/window popups, ~1.8s)
    const directHttp = await this.tryDirectCodexHttpBroadcast(prompt, fastModel);
    if (directHttp) {
      const parsedHttp = this.parseModelJsonOutput(directHttp.rawText);
      if (parsedHttp) {
        return {
          provider: 'codex',
          modelLabel: directHttp.modelLabel,
          headline: parsedHttp.headline,
          items: parsedHttp.items,
        };
      }
    }

    // 2. Fallback to direct native codex.exe (with CREATE_NO_WINDOW & unelevated sandbox)
    const isolatedCodexHome = this.ensureMinimalCodexHome();
    let rawText = '';
    let effectiveLabel = fastModel.label;
    try {
      rawText = await this.runCodexOnce(
        prompt,
        isolatedCodexHome,
        fastModel.slug,
        fastModel.effort,
      );
    } catch (err) {
      if (fastModel.slug && /model_not_found|not supported/i.test((err as Error).message || '')) {
        rawText = await this.runCodexOnce(prompt, isolatedCodexHome, '', 'low');
        effectiveLabel = 'Codex Default (Low)';
      } else {
        throw err;
      }
    }

    const parsed = this.parseModelJsonOutput(rawText);
    if (!parsed) return null;
    return {
      provider: 'codex',
      modelLabel: effectiveLabel,
      headline: parsed.headline,
      items: parsed.items,
    };
  }

  private async runClaudeBroadcast(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): Promise<{
    provider: Provider;
    modelLabel: string;
    headline: string;
    items: Array<{ id: string; summary: string }>;
  } | null> {
    const resolved = this.resolveCliExecutable('claude');
    if (!resolved) throw new Error('Claude CLI unavailable');

    const sysPrompt = this.buildBroadcastSystemPrompt();
    const userPrompt = this.buildBroadcastPrompt(mode, digests);
    const cliArgs = [
      '-p',
      '--safe-mode',
      '--strict-mcp-config',
      '--no-chrome',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--system-prompt',
      sysPrompt,
      '--model',
      'haiku',
      '--fallback-model',
      'sonnet',
      '--effort',
      'low',
      '--disallowedTools',
      'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch',
      '--output-format',
      'json',
    ];

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, ...resolved.envPatch };
    delete cleanEnv.CLAUDECODE;
    delete cleanEnv.CLAUDE_CODE_ENTRYPOINT;

    const { stdout } = await runProcessWithTimeout({
      command: resolved.command,
      args: [...resolved.prefixArgs, ...cliArgs],
      cwd: this.sandboxDir,
      shell: false,
      env: cleanEnv,
      stdinText: userPrompt,
      timeoutMs: 18_000,
      timeoutLabel: 'Claude broadcaster timeout',
    });

    let resultText = stdout.trim();
    try {
      const envelope = JSON.parse(resultText);
      if (typeof envelope?.result === 'string') {
        resultText = envelope.result;
      }
      const usageKeys = envelope?.modelUsage ? Object.keys(envelope.modelUsage) : [];
      if (usageKeys.length > 0 && usageKeys[0]) {
        this.lastResolvedClaudeModel = formatClaudeModelDisplay(usageKeys[0]);
        const claudeCh = this.cachedChannelStatuses.find((c) => c.provider === 'claude');
        if (claudeCh) claudeCh.model = this.lastResolvedClaudeModel;
      }
    } catch {}

    const parsed = this.parseModelJsonOutput(resultText);
    if (!parsed) return null;
    return {
      provider: 'claude',
      modelLabel: this.lastResolvedClaudeModel,
      headline: parsed.headline,
      items: parsed.items,
    };
  }
}
