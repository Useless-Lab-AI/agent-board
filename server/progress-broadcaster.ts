import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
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
  invalidateAntigravityCredentialsCache,
  pickAntigravityFastModel,
  resolveAntigravityCredentials,
  resolveAntigravityProjectId,
  sendAntigravityUserMessage,
  type AntigravityCredentials,
  type AntigravityFastModel,
} from './antigravity-ls.js';
import { getAntigravityTranscriptStatus } from './antigravity-meta.js';
import {
  BROADCASTER_PROMPT_PREFIX,
  BROADCASTER_SESSION_TITLE,
  type Discovery,
  type NativeSession,
} from './discovery.js';
import type { EventReader } from './event-reader.js';
import { hash } from './security.js';
import type { SessionStore } from './session-store.js';

const execFileAsync = promisify(execFile);

const MAX_AG_BROADCASTER_TURNS = 25;
const RUNNING_COOLDOWN_MS = 9_000;
const CHANNEL_BACKOFF_MS = 45_000;
const CLI_PROBE_TTL_MS = 120_000;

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
  onBroadcast: (state: BroadcastState) => void;
}

export class ProgressBroadcaster {
  private readonly sandboxDir: string;
  private enabled: boolean;
  private channelPreference: BroadcastChannelChoice;
  private locale: string;
  private agSession: StoredAgSession | null = null;
  private hiddenNativeIds = new Set<string>();

  private state: BroadcastState;
  private lastSummarizedSignature = '';
  private lastMilestoneSignature = '';
  private lastLlmCompletedAt = 0;
  private inFlight = false;
  private pendingEvaluate = false;
  private debounceTimer?: NodeJS.Timeout;
  private cooldownTimer?: NodeJS.Timeout;
  private closed = false;

  private channelBackoffUntil = new Map<Provider, number>();
  private cliExistsCache = new Map<string, { ok: boolean; checkedAt: number }>();
  private codexCacheMemo?: { mtimeMs: number; model: CodexFastModel | null };
  private lastResolvedClaudeModel = 'Claude Haiku (Low)';
  private cachedChannelStatuses: BroadcastChannelStatus[] = [
    { provider: 'antigravity', available: false, model: null },
    { provider: 'codex', available: false, model: null },
    { provider: 'claude', available: false, model: null },
  ];
  private lastChannelProbeAt = 0;
  private inFlightProbe?: Promise<BroadcastChannelStatus[]>;

  constructor(private readonly opts: ProgressBroadcasterOptions) {
    this.sandboxDir = path.join(opts.store.directory, 'broadcaster-sandbox');
    try {
      mkdirSync(this.sandboxDir, { recursive: true });
    } catch {}

    this.enabled = opts.store.getSetting('broadcaster_enabled') !== '0';
    const savedPref = opts.store.getSetting('broadcaster_channel_pref');
    this.channelPreference =
      savedPref === 'antigravity' || savedPref === 'codex' || savedPref === 'claude'
        ? savedPref
        : 'auto';
    this.locale = opts.store.getSetting('broadcaster_locale') || 'zh-CN';

    // Restore hidden native IDs so historical broadcaster sessions never leak into the board
    try {
      const rawHidden = opts.store.getSetting('broadcaster_hidden_ids');
      if (rawHidden) {
        const list = JSON.parse(rawHidden);
        if (Array.isArray(list)) {
          for (const id of list) {
            if (typeof id === 'string' && id) {
              this.hiddenNativeIds.add(id);
              opts.discovery.ignoredNativeIds.add(id);
            }
          }
        }
      }
    } catch {}

    try {
      const rawAg = opts.store.getSetting('broadcaster_ag_session');
      if (rawAg) {
        const parsed = JSON.parse(rawAg) as StoredAgSession;
        if (parsed && typeof parsed.cascadeId === 'string' && parsed.cascadeId) {
          this.agSession = parsed;
          this.registerHiddenNativeId(parsed.cascadeId);
        }
      }
    } catch {}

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

    this.state = {
      enabled: this.enabled,
      channelPreference: this.channelPreference,
      activeChannel: restoredCached?.activeChannel ?? null,
      activeModel: restoredCached?.activeModel ?? null,
      generating: false,
      mode: restoredCached?.mode ?? 'idle',
      headline: restoredCached?.headline ?? '',
      items: Array.isArray(restoredCached?.items) ? restoredCached!.items! : [],
      updatedAt: restoredCached?.updatedAt ?? Date.now(),
      availableChannels: this.cachedChannelStatuses,
      error: null,
    };
    if (restoredSig) {
      this.lastSummarizedSignature = restoredSig;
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

    if (typeof patch.enabled === 'boolean' && patch.enabled !== this.enabled) {
      this.enabled = patch.enabled;
      this.opts.store.setSetting('broadcaster_enabled', this.enabled ? '1' : '0');
      this.state.enabled = this.enabled;
      this.state.error = null;
      if (this.enabled) forceRun = true;
    }

    if (
      patch.channelPreference &&
      ['auto', 'antigravity', 'codex', 'claude'].includes(patch.channelPreference) &&
      patch.channelPreference !== this.channelPreference
    ) {
      this.channelPreference = patch.channelPreference;
      this.opts.store.setSetting('broadcaster_channel_pref', this.channelPreference);
      this.state.channelPreference = this.channelPreference;
      this.state.error = null;
      this.channelBackoffUntil.clear();
      forceRun = true;
    }

    if (
      typeof patch.locale === 'string' &&
      ['zh-CN', 'zh-TW', 'en-US', 'ja-JP'].includes(patch.locale) &&
      patch.locale !== this.locale
    ) {
      this.locale = patch.locale;
      this.opts.store.setSetting('broadcaster_locale', this.locale);
      forceRun = true;
    }

    await this.probeChannels(forceRun);
    if (forceRun) {
      this.lastSummarizedSignature = '';
      this.lastLlmCompletedAt = 0;
    }
    this.notifySessionsChanged({ immediate: forceRun, forceViewerWake: forceRun });
    return this.getState();
  }

  onViewerConnected() {
    void this.probeChannels(false).then(() => {
      this.notifySessionsChanged({ immediate: false, forceViewerWake: true });
    });
  }

  notifySessionsChanged(opts?: { immediate?: boolean; forceViewerWake?: boolean }) {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const delay = opts?.immediate ? 40 : 260;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.evaluate(Boolean(opts?.forceViewerWake));
    }, delay);
  }

  close() {
    this.closed = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
  }

  private emit() {
    if (this.closed) return;
    this.opts.onBroadcast(this.getState());
  }

  private async checkCliAvailable(bin: 'codex' | 'claude'): Promise<boolean> {
    const now = Date.now();
    const cached = this.cliExistsCache.get(bin);
    if (cached && now - cached.checkedAt < CLI_PROBE_TTL_MS) {
      return cached.ok;
    }
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    try {
      await execFileAsync(locator, [bin], { timeout: 2500, windowsHide: true });
      this.cliExistsCache.set(bin, { ok: true, checkedAt: now });
      return true;
    } catch {
      this.cliExistsCache.set(bin, { ok: false, checkedAt: now });
      return false;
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

    const run = (async () => {
      // 1. Antigravity probe
      let agModel: AntigravityFastModel | null = null;
      const isIsolatedAgTest = Boolean(process.env.AGENT_BOARD_ANTIGRAVITY_HOME);
      if (!isIsolatedAgTest) {
        try {
          const runner = await getAgentApiRunner(this.opts.antigravityHome);
          const creds = await resolveAntigravityCredentials(runner?.exe);
          if (creds) {
            agModel = await pickAntigravityFastModel(creds);
          }
        } catch {}
      }

      // 2. Codex probe
      let codexModel: CodexFastModel | null = null;
      const hasCodexHome =
        existsSync(path.join(this.opts.codexHome, 'auth.json')) ||
        existsSync(path.join(this.opts.codexHome, 'config.toml'));
      if (hasCodexHome && (await this.checkCliAvailable('codex'))) {
        codexModel = this.pickCodexFastModel();
      }

      // 3. Claude probe
      let claudeAvailable = false;
      const hasClaudeHome =
        existsSync(path.join(this.opts.claudeHome, '.credentials.json')) ||
        existsSync(path.join(this.opts.claudeHome, 'settings.json')) ||
        existsSync(path.join(this.opts.claudeHome, 'config.json'));
      if (hasClaudeHome && (await this.checkCliAvailable('claude'))) {
        claudeAvailable = true;
      }

      this.cachedChannelStatuses = [
        {
          provider: 'antigravity',
          available: Boolean(agModel),
          model: agModel?.label ?? null,
        },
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
    })();

    this.inFlightProbe = run;
    try {
      return await run;
    } finally {
      if (this.inFlightProbe === run) {
        this.inFlightProbe = undefined;
      }
    }
  }

  private selectTargetSessions(): {
    mode: 'active' | 'recent_completed' | 'idle';
    targets: SessionView[];
  } {
    const all = this.opts
      .getViews()
      .filter((s) => !s.archived && !this.hiddenNativeIds.has(s.nativeId))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.order - b.order);

    if (all.length === 0) {
      return { mode: 'idle', targets: [] };
    }

    const active = all.filter(
      (s) =>
        s.execution === 'WAITING_APPROVAL' ||
        s.execution === 'WAITING_INPUT' ||
        s.execution === 'RUNNING' ||
        s.activity?.label === '近期有输出',
    );

    if (active.length > 0) {
      const rank = (s: SessionView) => {
        if (s.execution === 'WAITING_APPROVAL') return 0;
        if (s.execution === 'WAITING_INPUT') return 1;
        if (s.execution === 'RUNNING') return 2;
        return 3;
      };
      active.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
      return { mode: 'active', targets: active.slice(0, 4) };
    }

    // No active tasks: keep bar permanently populated with the 1~2 most recently completed/updated tasks
    return {
      mode: 'recent_completed',
      targets: all.slice(0, 2),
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

  private async evaluate(forceViewerWake = false) {
    if (this.closed) return;
    if (this.inFlight) {
      this.pendingEvaluate = true;
      return;
    }

    const { mode, targets } = this.selectTargetSessions();
    if (mode === 'idle' || targets.length === 0) {
      const changed = this.state.mode !== 'idle' || this.state.items.length > 0;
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

    // If we haven't summarized this exact digest yet, make sure instant local data is reflected right away
    if (digestSignature !== this.lastSummarizedSignature) {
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
        !this.state.headline || this.state.mode !== mode || milestoneSignature !== this.lastMilestoneSignature;
      this.state = {
        ...this.state,
        mode,
        headline: needsInstantHeadline
          ? this.buildDeterministicHeadline(mode, digests)
          : this.state.headline,
        items: nextItems,
        updatedAt: Date.now(),
      };
      this.emit();
    }

    // Skip LLM call if disabled, unchanged, or no UI viewers connected
    if (!this.enabled) return;
    if (digestSignature === this.lastSummarizedSignature) return;
    if (!forceViewerWake && !this.opts.hasActiveViewers()) return;

    const isMilestoneChange = milestoneSignature !== this.lastMilestoneSignature;
    const elapsed = Date.now() - this.lastLlmCompletedAt;
    if (!isMilestoneChange && !forceViewerWake && this.lastLlmCompletedAt > 0 && elapsed < RUNNING_COOLDOWN_MS) {
      if (!this.cooldownTimer) {
        const waitMs = Math.max(250, RUNNING_COOLDOWN_MS - elapsed);
        this.cooldownTimer = setTimeout(() => {
          this.cooldownTimer = undefined;
          void this.evaluate(false);
        }, waitMs);
      }
      return;
    }

    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = undefined;
    }

    this.inFlight = true;
    this.state.generating = true;
    this.emit();

    try {
      await this.probeChannels(false);
      const llmRes = await this.invokeWithFallback(mode, digests);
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
        this.lastMilestoneSignature = milestoneSignature;
        this.lastLlmCompletedAt = Date.now();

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
      } else {
        // Cleanly remain on deterministic local summary if no LLM channel is currently reachable
        this.state.generating = false;
        this.lastSummarizedSignature = digestSignature;
        this.lastMilestoneSignature = milestoneSignature;
      }
    } catch (err) {
      this.state.generating = false;
      this.state.error = (err as Error).message || null;
    } finally {
      this.inFlight = false;
      this.emit();
      if (this.pendingEvaluate && !this.closed) {
        this.pendingEvaluate = false;
        this.notifySessionsChanged({ immediate: false });
      }
    }
  }

  private buildBroadcastPrompt(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
    includeSessionBootstrapHeader: boolean,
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

    const header = includeSessionBootstrapHeader ? `${BROADCASTER_PROMPT_PREFIX}\n` : '';
    const modeRule =
      mode === 'active'
        ? '当前为【活跃任务实况模式】：精炼播报各会话正在做什么；若有 WAITING_APPROVAL 或 WAITING_INPUT，必须在 headline 最前面醒目提醒用户确认或回答。'
        : '当前为【空闲常驻复盘模式】：所有会话均已暂停或完成，请精炼概括这 1~2 个最近完成任务的核心成果摘要。';

    return `${header}你是 Agent Board 顶栏的极速实况播报员。严禁调用任何工具、严禁读取文件、严禁输出任何多余解释或 Markdown 代码块，只输出一行合法 JSON。
语言：${langName}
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
    // Priority confirmed by user: Antigravity -> Codex -> Claude
    const defaultOrder: Provider[] = ['antigravity', 'codex', 'claude'];
    if (this.channelPreference === 'auto') return defaultOrder;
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
  } | null> {
    const now = Date.now();
    const order = this.getOrderedChannels();

    for (const provider of order) {
      const backoff = this.channelBackoffUntil.get(provider) ?? 0;
      if (backoff > now) continue;

      const status = this.cachedChannelStatuses.find((c) => c.provider === provider);
      if (!status?.available) continue;

      try {
        if (provider === 'antigravity') {
          const res = await this.runAntigravityBroadcast(mode, digests);
          if (res) {
            this.channelBackoffUntil.delete('antigravity');
            return res;
          }
        } else if (provider === 'codex') {
          const res = await this.runCodexBroadcast(mode, digests);
          if (res) {
            this.channelBackoffUntil.delete('codex');
            return res;
          }
        } else if (provider === 'claude') {
          const res = await this.runClaudeBroadcast(mode, digests);
          if (res) {
            this.channelBackoffUntil.delete('claude');
            return res;
          }
        }
      } catch {
        this.channelBackoffUntil.set(provider, Date.now() + CHANNEL_BACKOFF_MS);
      }
    }

    return null;
  }

  private getAgTranscriptPath(cascadeId: string): string {
    return path.join(
      this.opts.antigravityHome,
      'brain',
      cascadeId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
  }

  private waitForAgResponseAfterOffset(
    transcriptPath: string,
    startOffset: number,
    timeoutMs = 15_000,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let watcher: FSWatcher | undefined;
      let pollTimer: NodeJS.Timeout | undefined;
      let timeoutTimer: NodeJS.Timeout | undefined;

      const finish = (err?: Error, content?: string) => {
        if (settled) return;
        settled = true;
        if (watcher) {
          try {
            watcher.close();
          } catch {}
        }
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (err) reject(err);
        else resolve(content ?? '');
      };

      const checkTail = () => {
        if (settled) return;
        try {
          if (!existsSync(transcriptPath)) return;
          const st = statSync(transcriptPath);
          if (st.size <= startOffset) return;
          const readLen = Math.min(st.size - startOffset, 131_072);
          const readStart = st.size - readLen;
          const fd = openSync(transcriptPath, 'r');
          let chunk = '';
          try {
            const buf = Buffer.alloc(readLen);
            readSync(fd, buf, 0, readLen, readStart);
            chunk = buf.toString('utf8');
          } finally {
            closeSync(fd);
          }

          const lines = chunk.split('\n');
          // Examine complete lines (all lines before the final newline)
          const completeCount = chunk.endsWith('\n') ? lines.length : Math.max(0, lines.length - 1);
          for (let i = completeCount - 1; i >= 0; i--) {
            const line = lines[i]?.trim();
            if (!line) continue;
            try {
              const rec = JSON.parse(line);
              if (rec?.type === 'PLANNER_RESPONSE') {
                const tools = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
                if (rec.status === 'DONE' && tools.length === 0 && typeof rec.content === 'string' && rec.content.trim()) {
                  finish(undefined, rec.content.trim());
                  return;
                }
                if (rec.status === 'ERROR' || rec.status === 'FAILED') {
                  finish(new Error('Antigravity broadcaster step failed'));
                  return;
                }
              }
            } catch {}
          }
        } catch {}
      };

      timeoutTimer = setTimeout(() => {
        finish(new Error('Antigravity broadcaster response timeout'));
      }, timeoutMs);

      pollTimer = setInterval(checkTail, 130);
      try {
        const dir = path.dirname(transcriptPath);
        if (existsSync(dir)) {
          watcher = watch(dir, () => checkTail());
          watcher.on('error', () => {});
        }
      } catch {}

      checkTail();
    });
  }

  private async createAntigravityBroadcasterSession(
    creds: AntigravityCredentials,
    initialPrompt: string,
  ): Promise<{ cascadeId: string; responseText: string }> {
    const runner = await getAgentApiRunner(this.opts.antigravityHome);
    if (!runner) throw new Error('Antigravity agentapi unavailable');

    const projectId = await resolveAntigravityProjectId(
      this.sandboxDir,
      this.opts.antigravityHome,
      creds,
    );

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ANTIGRAVITY_SOURCE_METADATA;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    delete env.ANTIGRAVITY_TRAJECTORY_ID;
    env.ANTIGRAVITY_LS_ADDRESS = creds.address;
    env.ANTIGRAVITY_CSRF_TOKEN = creds.csrfToken;
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;

    const args = [
      ...runner.argsPrefix,
      'new-conversation',
      '--model=flash',
      `--title=${BROADCASTER_SESSION_TITLE}`,
      initialPrompt,
    ];

    const { stdout } = await execFileAsync(runner.exe, args, {
      env,
      cwd: this.sandboxDir,
      shell: runner.shell,
      windowsHide: true,
      timeout: 18_000,
    });

    let cascadeId = '';
    try {
      const parsed = JSON.parse(stdout);
      cascadeId =
        parsed?.response?.newConversation?.conversationId ||
        parsed?.newConversation?.conversationId ||
        parsed?.conversationId ||
        '';
    } catch {
      const m = stdout.match(/"conversationId":\s*"([^"]+)"/);
      if (m) cascadeId = m[1];
    }

    if (!cascadeId) {
      throw new Error('Failed to obtain broadcaster cascadeId');
    }

    this.registerHiddenNativeId(cascadeId);
    this.agSession = { cascadeId, turns: 1, createdAt: Date.now() };
    this.opts.store.setSetting('broadcaster_ag_session', JSON.stringify(this.agSession));

    const transcriptPath = this.getAgTranscriptPath(cascadeId);
    const responseText = await this.waitForAgResponseAfterOffset(transcriptPath, 0, 15_000);
    return { cascadeId, responseText };
  }

  private async runAntigravityBroadcast(
    mode: 'active' | 'recent_completed',
    digests: SessionDigest[],
  ): Promise<{
    provider: Provider;
    modelLabel: string;
    headline: string;
    items: Array<{ id: string; summary: string }>;
  } | null> {
    const runner = await getAgentApiRunner(this.opts.antigravityHome);
    let creds = await resolveAntigravityCredentials(runner?.exe);
    if (!creds) throw new Error('Antigravity credentials unavailable');

    let fastModel = await pickAntigravityFastModel(creds);
    if (!fastModel) {
      invalidateAntigravityCredentialsCache();
      creds = await resolveAntigravityCredentials(runner?.exe);
      if (!creds) throw new Error('Antigravity credentials unavailable');
      fastModel = await pickAntigravityFastModel(creds);
    }
    if (!fastModel) throw new Error('No Antigravity fast model available');

    let responseText = '';
    const existing = this.agSession;
    const existingTranscript = existing ? this.getAgTranscriptPath(existing.cascadeId) : '';
    const existingStatus =
      existing && existsSync(existingTranscript)
        ? getAntigravityTranscriptStatus(existingTranscript)
        : null;

    const canReuseExisting =
      existing &&
      existing.turns < MAX_AG_BROADCASTER_TURNS &&
      existsSync(existingTranscript) &&
      existingStatus?.state !== 'RUNNING' &&
      existingStatus?.state !== 'WAITING_INPUT';

    if (canReuseExisting && existing) {
      const prompt = this.buildBroadcastPrompt(mode, digests, false);
      const beforeOffset = statSync(existingTranscript).size;
      const rpcRes = await sendAntigravityUserMessage(creds, existing.cascadeId, prompt, {
        planModelOverride: fastModel.planModel,
      });

      if (rpcRes.ok) {
        existing.turns += 1;
        this.opts.store.setSetting('broadcaster_ag_session', JSON.stringify(existing));
        responseText = await this.waitForAgResponseAfterOffset(
          existingTranscript,
          beforeOffset,
          14_000,
        );
      } else {
        // Rotate to a fresh broadcaster session if existing cascade is stale
        this.agSession = null;
        const freshPrompt = this.buildBroadcastPrompt(mode, digests, true);
        const created = await this.createAntigravityBroadcasterSession(creds, freshPrompt);
        responseText = created.responseText;
      }
    } else {
      const freshPrompt = this.buildBroadcastPrompt(mode, digests, true);
      const created = await this.createAntigravityBroadcasterSession(creds, freshPrompt);
      responseText = created.responseText;
    }

    const parsed = this.parseModelJsonOutput(responseText);
    if (!parsed) return null;
    return {
      provider: 'antigravity',
      modelLabel: fastModel.label,
      headline: parsed.headline,
      items: parsed.items,
    };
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

    const prompt = this.buildBroadcastPrompt(mode, digests, false);
    const outFile = path.join(this.sandboxDir, `codex-broadcast-${randomUUID()}.txt`);
    const args: string[] = [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '-c',
      `model_reasoning_effort="${fastModel.effort}"`,
    ];
    if (fastModel.slug) {
      args.push('-m', fastModel.slug);
    }
    args.push('-o', outFile, '-');

    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn('codex', args, {
          cwd: this.sandboxDir,
          shell: process.platform === 'win32',
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            CODEX_HOME: this.opts.codexHome,
          },
        });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('Codex broadcaster timeout'));
        }, 18_000);

        child.stdout.on('data', (d) => (out += d.toString('utf8')));
        child.stderr.on('data', (d) => (err += d.toString('utf8')));
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0 && !existsSync(outFile) && !out.trim()) {
            reject(new Error(err.trim() || `Codex exited with code ${code}`));
            return;
          }
          resolve(out);
        });
        child.stdin.write(prompt);
        child.stdin.end();
      });

      const rawText = existsSync(outFile) ? readFileSync(outFile, 'utf8') : stdout;
      const parsed = this.parseModelJsonOutput(rawText);
      if (!parsed) return null;
      return {
        provider: 'codex',
        modelLabel: fastModel.label,
        headline: parsed.headline,
        items: parsed.items,
      };
    } finally {
      try {
        if (existsSync(outFile)) unlinkSync(outFile);
      } catch {}
    }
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
    const prompt = this.buildBroadcastPrompt(mode, digests, false);
    const args = [
      '-p',
      '--no-session-persistence',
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

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn('claude', args, {
        cwd: this.sandboxDir,
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Claude broadcaster timeout'));
      }, 20_000);

      child.stdout.on('data', (d) => (out += d.toString('utf8')));
      child.stderr.on('data', (d) => (err += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 && !out.trim()) {
          reject(new Error(err.trim() || `Claude exited with code ${code}`));
          return;
        }
        resolve(out);
      });
      child.stdin.write(prompt);
      child.stdin.end();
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
