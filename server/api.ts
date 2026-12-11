#!/usr/bin/env node
import { createServer, get as httpGet, type ServerResponse } from 'node:http';
import { get as httpsGet } from 'node:https';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createWriteStream, existsSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { contained, guard, hash, HttpError, jsonBody } from './security.js';
import { Discovery, vectorOf } from './discovery.js';
import { advanced, mergePosition, SessionStore } from './session-store.js';
import { EventReader, type Observed } from './event-reader.js';
import { claudeStatuses } from './claude-reader.js';
import { antigravityStatuses } from './antigravity-reader.js';
import { Interactions } from './interaction.js';
import { SessionTitles } from './session-titles.js';
import type { SessionView, Vector } from '../shared/types.js';
import type { InteractionAttachment } from '../shared/interaction.js';
import { createSession } from './session-creator.js';
import { getAvailableModels } from './models.js';
import { extractRequestToken, RemoteControlManager } from './remote-control.js';
import { buildWaitingPushPayload, WebPushManager } from './web-push.js';
import { ProgressBroadcaster } from './progress-broadcaster.js';
const port = Number(process.env.AGENT_BOARD_PORT ?? 4317);
const listenHost = process.env.AGENT_BOARD_HOST ?? '0.0.0.0';
const codexHome = process.env.AGENT_BOARD_CODEX_HOME ?? path.join(os.homedir(), '.codex');
const claudeHome = process.env.AGENT_BOARD_CLAUDE_HOME ?? path.join(os.homedir(), '.claude');
const antigravityHome =
  process.env.AGENT_BOARD_ANTIGRAVITY_HOME ??
  (process.env.AGENT_BOARD_CODEX_HOME
    ? path.join(path.dirname(process.env.AGENT_BOARD_CODEX_HOME), 'antigravity')
    : path.join(os.homedir(), '.gemini', 'antigravity'));
const store = new SessionStore(
  process.env.AGENT_BOARD_DATA ??
    path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'), 'AgentBoard'),
);
const webPush = new WebPushManager(store);
let pushBaselineInitialized = false;
const notifiedWaitingStates = new Map<string, string>();
let lastPushNotificationAt = 0;
const PUSH_NOTIFY_COOLDOWN_MS = 5 * 60 * 1000;
const discovery = new Discovery(
  [
    { provider: 'codex', root: path.join(codexHome, 'sessions') },
    { provider: 'codex', root: path.join(codexHome, 'archived_sessions') },
    { provider: 'claude', root: path.join(claudeHome, 'projects') },
    ...((process.env.AGENT_BOARD_ANTIGRAVITY_HOME || existsSync(path.join(antigravityHome, 'brain')))
      ? [{ provider: 'antigravity' as const, root: path.join(antigravityHome, 'brain') }]
      : []),
  ],
  store,
);
const events = new EventReader(store.secret);
const titles = new SessionTitles(codexHome, claudeHome, antigravityHome);
const observations = new Map<string, Observed>();
const activityBaselines = new Map<string, Vector>();
const clients = new Set<ServerResponse>();
const viewerClients = new Set<ServerResponse>();
function broadcast(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
  for (const client of [...clients]) {
    try {
      client.write(payload);
    } catch {
      clients.delete(client);
      viewerClients.delete(client);
    }
  }
}
const remoteControl = new RemoteControlManager(store, port, () => {
  broadcast('remote_control', {});
});
const runtimeStates = new Map<string,string>();
const interactions = new Interactions(codexHome, claudeHome, (id) => {
  broadcast('interaction', { id });
  const state = interactions.activeState(id)?.state ?? '';
  if (runtimeStates.get(id) !== state) {
    runtimeStates.set(id, state);
    broadcast('change', {});
    checkAndDispatchPushNotifications();
    broadcaster.notifySessionsChanged({
      immediate: state === 'WAITING_APPROVAL' || state === 'WAITING_INPUT',
    });
    void reconcile();
  }
}, antigravityHome);
let agStatuses = new Map<string, { state: SessionView['execution']; reason: string }>();
let statuses = new Map<
  string,
  { state: SessionView['execution']; reason: string; updatedAt?: number; subagentRev?: string }
>();
let scanError: string | null = null;
let scan: Promise<void> | undefined;
let initialized = false;
const broadcaster = new ProgressBroadcaster({
  store,
  discovery,
  events,
  codexHome,
  claudeHome,
  antigravityHome,
  getViews: () => [...discovery.sessions.keys()].map(view),
  hasActiveViewers: () => viewerClients.size > 0,
  isInitialized: () => initialized,
  onBroadcast: (state) => broadcast('progress', state),
});

interface ServerUpdateState {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string;
  downloadUrl: string | null;
  progressPercent: number | null;
  error: string | null;
}

const serverUpdateState: ServerUpdateState = {
  status: 'idle',
  currentVersion: '0.1.2',
  latestVersion: null,
  releaseUrl: 'https://github.com/Useless-Lab-AI/agent-board/releases/latest',
  downloadUrl: null,
  progressPercent: null,
  error: null,
};

let serverDownloadedInstallerPath: string | null = null;

async function resolveServerVersion(): Promise<string> {
  let currentVersion = serverUpdateState.currentVersion || '0.1.2';
  try {
    const selfDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const pkgCandidates = [
      path.resolve(selfDir, '../../package.json'),
      path.resolve(selfDir, '../package.json'),
      path.resolve(process.cwd(), 'package.json'),
    ];
    for (const p of pkgCandidates) {
      if (existsSync(p)) {
        const pkg = JSON.parse(await readFile(p, 'utf8'));
        if (pkg?.name === 'agent-board' && typeof pkg.version === 'string' && pkg.version) {
          currentVersion = pkg.version;
          break;
        }
      }
    }
  } catch {}
  return currentVersion;
}

async function fetchLatestReleaseInfo(currentVersion: string) {
  const ghRes = await fetch('https://api.github.com/repos/Useless-Lab-AI/agent-board/releases/latest', {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `Agent-Board/${currentVersion}`,
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!ghRes.ok) {
    throw new Error(`GitHub API HTTP ${ghRes.status}`);
  }
  const release = (await ghRes.json()) as {
    tag_name?: string;
    html_url?: string;
    published_at?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const latestVersion = String(release.tag_name ?? '').replace(/^v/i, '').trim() || currentVersion;
  const parseVer = (v: string) =>
    v
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [cMaj = 0, cMin = 0, cPat = 0] = parseVer(currentVersion);
  const [lMaj = 0, lMin = 0, lPat = 0] = parseVer(latestVersion);
  const hasUpdate =
    lMaj > cMaj || (lMaj === cMaj && lMin > cMin) || (lMaj === cMaj && lMin === cMin && lPat > cPat);

  let downloadUrl: string | null = null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const plat = process.platform;
  const arch = process.arch;
  for (const a of assets) {
    const name = String(a.name ?? '').toLowerCase();
    const dl = a.browser_download_url ?? null;
    if (!dl || name.endsWith('.blockmap') || name.endsWith('.yml') || name.endsWith('.txt')) continue;
    if (plat === 'win32' && name.endsWith('.exe')) {
      downloadUrl = dl;
      break;
    }
    if (plat === 'darwin' && name.endsWith('.dmg')) {
      if ((arch === 'arm64' && name.includes('arm64')) || (arch !== 'arm64' && name.includes('x64'))) {
        downloadUrl = dl;
        break;
      }
      if (!downloadUrl) downloadUrl = dl;
    }
    if (plat === 'linux' && (name.endsWith('.appimage') || name.endsWith('.deb'))) {
      if (name.endsWith('.appimage')) {
        downloadUrl = dl;
        break;
      }
      if (!downloadUrl) downloadUrl = dl;
    }
  }

  return {
    currentVersion,
    latestVersion,
    hasUpdate,
    releaseUrl: release.html_url ?? 'https://github.com/Useless-Lab-AI/agent-board/releases/latest',
    downloadUrl,
    publishedAt: release.published_at ?? null,
  };
}

function downloadInstallerToTemp(urlStr: string, destPath: string, redirectsLeft = 5): Promise<string> {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) {
      reject(new Error('Too many redirects while downloading update installer'));
      return;
    }
    const partPath = `${destPath}.part`;
    const client = urlStr.startsWith('https:') ? httpsGet : httpGet;
    const req = client(
      urlStr,
      {
        headers: {
          'User-Agent': `Agent-Board/${serverUpdateState.currentVersion}`,
        },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          downloadInstallerToTemp(nextUrl, destPath, redirectsLeft - 1)
            .then(resolve)
            .catch(reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download HTTP ${res.statusCode}`));
          return;
        }
        const totalBytes = Number(res.headers['content-length'] ?? 0);
        let receivedBytes = 0;
        const fileStream = createWriteStream(partPath);
        res.on('data', (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (totalBytes > 0) {
            const pct = Math.max(1, Math.min(99, Math.round((receivedBytes / totalBytes) * 100)));
            serverUpdateState.progressPercent = pct;
          }
        });
        res.pipe(fileStream);
        fileStream.on('finish', () => {
          fileStream.close(() => {
            try {
              if (existsSync(destPath)) unlinkSync(destPath);
              renameSync(partPath, destPath);
              resolve(destPath);
            } catch (e) {
              reject(e);
            }
          });
        });
        fileStream.on('error', (err) => {
          try {
            if (existsSync(partPath)) unlinkSync(partPath);
          } catch {}
          reject(err);
        });
      },
    );
    req.setTimeout(30000, () => {
      req.destroy(new Error('Download connection timed out'));
    });
    req.on('error', (err) => {
      try {
        if (existsSync(partPath)) unlinkSync(partPath);
      } catch {}
      reject(err);
    });
  });
}

function launchServerDownloadedInstaller(): boolean {
  if (!serverDownloadedInstallerPath || !existsSync(serverDownloadedInstallerPath)) {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const args = ['--updated', '/S', '--force-run'];
      const defaultInstallDir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'agent-board');
      if (existsSync(defaultInstallDir)) {
        args.push(`/D=${defaultInstallDir}`);
      }
      const child = spawn(serverDownloadedInstallerPath, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      broadcast('system-update-quit', {});
      return true;
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [serverDownloadedInstallerPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return true;
    }
  } catch {}
  return false;
}

async function startServerUpdateDownload(): Promise<ServerUpdateState & { fallbackBrowser?: boolean }> {
  if (serverUpdateState.status === 'downloading') {
    return { ...serverUpdateState };
  }
  serverUpdateState.currentVersion = await resolveServerVersion();
  if (!serverUpdateState.downloadUrl) {
    try {
      const info = await fetchLatestReleaseInfo(serverUpdateState.currentVersion);
      serverUpdateState.latestVersion = info.latestVersion;
      serverUpdateState.releaseUrl = info.releaseUrl;
      serverUpdateState.downloadUrl = info.downloadUrl;
    } catch {}
  }
  if (!serverUpdateState.downloadUrl) {
    return { ...serverUpdateState, fallbackBrowser: true };
  }

  serverUpdateState.status = 'downloading';
  serverUpdateState.progressPercent = 0;
  serverUpdateState.error = null;
  serverDownloadedInstallerPath = null;

  const dlUrl = serverUpdateState.downloadUrl;
  const parsedUrl = new URL(dlUrl);
  const fileName = path.basename(parsedUrl.pathname) || `Agent-Board-${serverUpdateState.latestVersion || 'latest'}-installer.exe`;
  const destPath = path.join(os.tmpdir(), fileName);

  void downloadInstallerToTemp(dlUrl, destPath)
    .then((savedPath) => {
      serverDownloadedInstallerPath = savedPath;
      serverUpdateState.status = 'downloaded';
      serverUpdateState.progressPercent = 100;
      serverUpdateState.error = null;
      setTimeout(() => {
        launchServerDownloadedInstaller();
      }, 500);
    })
    .catch((err) => {
      serverUpdateState.status = 'error';
      serverUpdateState.error = (err as Error).message || String(err);
    });

  return { ...serverUpdateState };
}

const PROJECT_MARKERS = [
  '.git',
  '.svn',
  '.hg',
  'package.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'go.mod',
  'Cargo.toml',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'tsconfig.json',
  'vite.config.ts',
  '.idea',
  '.vscode',
  '.cursor',
  'AGENTS.md',
  'CLAUDE.md',
  '.codexignore',
  'docker-compose.yml',
  'Dockerfile',
];

function isNonProjectPath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return true;
  const cleaned = rawPath.trim().replace(/[/\\]+$/, '');
  if (!cleaned) return true;
  const norm = cleaned.replace(/\//g, '\\').toLowerCase();
  const home = os.homedir().replace(/\//g, '\\').toLowerCase();

  if (/^[a-z]:$/i.test(norm) || norm === '\\') return true;
  if (
    norm === home ||
    norm === `${home}\\documents` ||
    norm === `${home}\\desktop` ||
    norm === `${home}\\downloads` ||
    norm === `${home}\\appdata`
  ) {
    return true;
  }

  const blacklistedSegments = [
    '\\documents\\codex\\',
    '\\.claude\\',
    '\\.codex\\',
    '\\.gemini\\',
    '\\.worktrees\\',
    '\\.codex-worktrees\\',
    '\\appdata\\',
    '\\node_modules\\',
    '\\temp\\',
    '\\tmp\\',
  ];
  const withTrailing = `${norm}\\`;
  for (const seg of blacklistedSegments) {
    if (withTrailing.includes(seg)) return true;
  }

  const base = path.basename(norm);
  if (
    base.startsWith('.codex-') ||
    base.startsWith('.backup-worktree') ||
    base === '.claude' ||
    base === '.codex' ||
    base === '.gemini' ||
    base === '.worktrees'
  ) {
    return true;
  }
  return false;
}

function hasProjectMarker(dirPath: string): boolean {
  try {
    for (const marker of PROJECT_MARKERS) {
      if (existsSync(path.join(dirPath, marker))) return true;
    }
    const entries = readdirSync(dirPath);
    if (
      entries.some(
        (e) => e.endsWith('.sln') || e.endsWith('.csproj') || e.endsWith('.code-workspace'),
      )
    ) {
      return true;
    }
  } catch {}
  return false;
}

function resolveValidProjectDir(rawPath: string, requireMarker = true): string | null {
  if (isNonProjectPath(rawPath)) return null;
  try {
    if (!existsSync(rawPath)) return null;
    const st = statSync(rawPath);
    if (!st.isDirectory()) return null;
    let real = realpathSync.native ? realpathSync.native(rawPath) : realpathSync(rawPath);
    if (isNonProjectPath(real)) return null;

    if (!existsSync(path.join(real, '.git'))) {
      let curr = real;
      for (let i = 0; i < 2; i++) {
        const parent = path.dirname(curr);
        if (!parent || parent === curr || isNonProjectPath(parent)) break;
        if (existsSync(path.join(parent, '.git'))) {
          real = parent;
          break;
        }
        curr = parent;
      }
    }

    if (requireMarker && !hasProjectMarker(real)) return null;
    return real;
  } catch {
    return null;
  }
}

const fingerprint = () =>
  hash(
    JSON.stringify([
      [...discovery.sessions.values()].map((s) => [
        s.id,
        s.files.map((f) => [f.size, f.mtime]),
        observations.get(s.id)?.state,
        observations.get(s.id)?.activity,
      ]),
      [...statuses],
      [...agStatuses],
      [...titles.values],
      discovery.sources,
    ]),
  );
let pendingReconcile = false;
async function reconcile() {
  if (scan) {
    pendingReconcile = true;
    return scan;
  }
  pendingReconcile = false;
  scan = (async () => {
    const wasInitialized = initialized;
    const before = fingerprint();
    await discovery.scan();
    for (const id of activityBaselines.keys())
      if (!discovery.sessions.has(id)) activityBaselines.delete(id);
    await titles.refresh(discovery.sessions.values());
    statuses = await claudeStatuses(claudeHome, discovery.sessions.values());
    agStatuses = await antigravityStatuses(
      antigravityHome,
      discovery.sessions,
      broadcaster.ignoredIds,
    );
    const sorted = [...discovery.sessions.values()].sort(
      (a, b) =>
        Math.max(0, ...b.files.map((f) => f.mtime)) - Math.max(0, ...a.files.map((f) => f.mtime)),
    );
    for (const session of sorted) store.ensure(session.id, vectorOf(session));
    const observeSession = async (session: (typeof sorted)[number]) => {
      const meta = store.get(session.id)!;
      try {
        const previousBaseline = activityBaselines.get(session.id) ?? {};
        const baseline = Object.fromEntries(
          session.files.map((file) => [
            file.key,
            previousBaseline[file.key]?.generation === file.generation
              ? previousBaseline[file.key]
              : { generation: file.generation, offset: file.size },
          ]),
        );
        activityBaselines.set(session.id, baseline);
        let previous = observations.get(session.id);
        if (
          previous &&
          session.files.length > 0 &&
          Object.keys(previous.progress).length === session.files.length &&
          session.files.every((f) => {
            const p = previous!.progress[f.key];
            return p && p.generation === f.generation && p.offset === f.size && !p.skipping;
          })
        ) {
          return;
        }
        if (!previous && Object.keys(meta.progress).length) {
          const seed = await events.observe(session);
          previous = {
            ...seed,
            progress: meta.progress,
            output: meta.observed,
          };
        }
        let prevProgress = previous?.progress ?? {};
        let observation = await events.observe(session, previous, baseline);
        while (
          session.files.some((f) => {
            const p = observation.progress[f.key];
            const prev = prevProgress[f.key];
            const advancedProgress = !prev || prev.generation !== p?.generation || (p?.offset ?? 0) > prev.offset;
            return (
              p &&
              p.generation === f.generation &&
              p.offset < f.size &&
              !p.skipping &&
              advancedProgress
            );
          })
        ) {
          prevProgress = observation.progress;
          observation = await events.observe(session, observation, baseline);
        }
        observations.set(session.id, observation);
        const latestMeta = store.get(session.id)!;
        const serialized = JSON.stringify(latestMeta);
        latestMeta.observed = mergePosition(latestMeta.observed, observation.output);
        latestMeta.progress = observation.progress;
        if (session.files.length)
          latestMeta.observed = Object.fromEntries(
            Object.entries(latestMeta.observed).filter(([key]) =>
              session.files.some((f) => f.key === key),
            ),
          );
        if (latestMeta.archived && advanced(latestMeta.observed, latestMeta.archived))
          latestMeta.archived = null;
        if (JSON.stringify(latestMeta) !== serialized) store.save(latestMeta);
      } catch {
        observations.set(session.id, {
          progress: {},
          output: {},
          state: 'UNKNOWN',
          reason: '原生文件读取失败',
          diagnostics: ['原生文件读取失败，请检查权限或来源目录'],
        });
      }
    };
    for (let i = 0; i < sorted.length; i += 16)
      await Promise.all(sorted.slice(i, i + 16).map(observeSession));
    scanError = null;
    initialized = true;
    const after = fingerprint();
    if (after !== before) broadcast('change', {});
    if (after !== before || !wasInitialized) {
      broadcaster.notifySessionsChanged({ immediate: false });
    }
    checkAndDispatchPushNotifications();
  })()
    .catch(() => {
      scanError = '来源扫描失败，请检查文件权限与应用数据目录';
      broadcast('change', { sourceUnavailable: true });
    })
    .finally(() => {
      scan = undefined;
      if (pendingReconcile) {
        pendingReconcile = false;
        scheduleReconcile(200);
      }
    });
  return scan;
}

function checkAndDispatchPushNotifications() {
  if (!initialized) return;
  const currentWaiting = new Map<string, SessionView>();
  for (const id of discovery.sessions.keys()) {
    try {
      const v = view(id);
      if (
        !v.archived &&
        (v.execution === 'WAITING_APPROVAL' || v.execution === 'WAITING_INPUT')
      ) {
        currentWaiting.set(id, v);
      }
    } catch {}
  }

  if (!pushBaselineInitialized) {
    pushBaselineInitialized = true;
    for (const [id, v] of currentWaiting) {
      notifiedWaitingStates.set(id, `${v.execution}:${v.stateReason}`);
    }
    return;
  }

  for (const id of [...notifiedWaitingStates.keys()]) {
    if (!currentWaiting.has(id)) {
      notifiedWaitingStates.delete(id);
    }
  }

  const now = Date.now();
  for (const [id, v] of currentWaiting) {
    const stateSignature = `${v.execution}:${v.stateReason}`;
    if (notifiedWaitingStates.get(id) !== stateSignature) {
      if (now - lastPushNotificationAt < PUSH_NOTIFY_COOLDOWN_MS) {
        continue;
      }
      notifiedWaitingStates.set(id, stateSignature);
      lastPushNotificationAt = now;
      if (webPush.getSubscriptionCount() > 0) {
        void webPush.sendToAll((sub) =>
          buildWaitingPushPayload(
            {
              id: v.id,
              provider: v.provider,
              title: v.title,
              execution: v.execution as 'WAITING_APPROVAL' | 'WAITING_INPUT',
              stateReason: v.stateReason,
            },
            sub.lang,
          ),
        );
      }
    }
  }
}

const rootWatchers: FSWatcher[] = [];
let reconcileDebounce: NodeJS.Timeout | undefined;

function scheduleReconcile(delayMs = 80) {
  if (reconcileDebounce) clearTimeout(reconcileDebounce);
  reconcileDebounce = setTimeout(() => {
    reconcileDebounce = undefined;
    void reconcile();
  }, delayMs);
}

function initRootWatchers() {
  const watchDirs = new Set<string>();
  for (const root of discovery.roots) {
    if (existsSync(root.root)) {
      watchDirs.add(root.root);
    }
  }
  for (const sub of ['agent-board-bridges', 'agent-board-channels', 'sessions']) {
    const dir = path.join(claudeHome, sub);
    if (existsSync(dir)) {
      watchDirs.add(dir);
    }
  }
  if (existsSync(antigravityHome)) {
    watchDirs.add(antigravityHome);
  }
  for (const dir of watchDirs) {
    try {
      const w = watch(dir, { recursive: true }, (_eventType, filename) => {
        if (filename) {
          const lower = filename.toLowerCase();
          if (
            lower.endsWith('-shm') ||
            lower.endsWith('-wal') ||
            lower.endsWith('-journal') ||
            lower.endsWith('.lock') ||
            lower.endsWith('.tmp') ||
            broadcaster.shouldIgnoreWatchedFile(dir, filename)
          ) {
            return;
          }
        }
        scheduleReconcile(80);
      });
      w.on('error', () => {});
      rootWatchers.push(w);
    } catch {}
  }
}

void reconcile();
initRootWatchers();
const interval = setInterval(() => {
  if (!scan) void reconcile();
}, 2000);
// Expiration is a presentation change: no native reads and no event revision bump.
const activityInterval = setInterval(() => {
  let changed = false;
  for (const observation of observations.values()) {
    const activity = observation.activity;
    if (activity && !activity.expired && Date.now() - activity.lastOutputAt >= 30000) {
      activity.expired = true;
      changed = true;
    }
  }
  if (changed) {
    broadcast('change', {});
    broadcaster.notifySessionsChanged({ immediate: false });
  }
}, 1000);
function view(id: string): SessionView {
  const s = discovery.sessions.get(id)!;
  let meta = store.get(id);
  if (!meta) {
    store.ensure(s.id, vectorOf(s));
    meta = store.get(id)!;
  }
  const obs = observations.get(id);
  const name = titles.values.get(id);
  const live =
    s.provider === 'claude'
      ? statuses.get(s.nativeId)
      : s.provider === 'antigravity'
        ? agStatuses.get(s.nativeId)
        : undefined;
  const owned = interactions.activeState(id);
  const nativeExecution = live?.state ?? obs?.state ?? 'UNKNOWN';
  const execution = owned ? owned.state : nativeExecution;
  const unread = advanced(meta.observed, meta.read ?? meta.baseline);
  const attention = meta.archived
    ? 'ARCHIVED'
    : unread
      ? nativeExecution === 'COMPLETED'
        ? 'UNREAD_COMPLETION'
        : 'UNREAD_OUTPUT'
      : meta.read
        ? 'READ'
        : 'BASELINE_EXISTING';
  return {
    id: s.id,
    nativeId: s.nativeId,
    provider: s.provider,
    title: name?.title ?? `未命名会话 · ${s.nativeId.slice(0, 8)}`,
    cwd: s.cwd,
    segments: s.files.length,
    order: meta.ordinal,
    execution,
    stateReason: owned?.reason ?? live?.reason ?? obs?.reason ?? '来源未知',
    ...(obs?.activity
      ? {
          activity: {
            label: obs.activity.expired ? ('暂未更新' as const) : ('近期有输出' as const),
            observedAt: obs.activity.lastOutputAt,
          },
        }
      : {}),
    attention,
    archived: !!meta.archived,
    discoveredAt: meta.discovered,
    updatedAt: Math.max(
      s.files.length ? Math.max(0, ...s.files.map((f) => f.mtime)) : (s.createdAt ?? 0),
      obs?.activity?.lastOutputAt ?? 0,
      (live as { updatedAt?: number } | undefined)?.updatedAt ?? 0,
    ),
    diagnostics: [
      ...s.diagnostics,
      ...(obs?.diagnostics ?? []),
      ...(name?.diagnostic ? [name.diagnostic] : []),
    ],
    revision: hash(JSON.stringify([vectorOf(s), obs?.state, live, owned, meta])),
  };
}
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const isPublicStaticAsset =
      req.method === 'GET' &&
      (url.pathname.startsWith('/assets/') ||
        url.pathname === '/api/ping' ||
        url.pathname === '/icon.svg' ||
        url.pathname === '/apple-touch-icon.png' ||
        url.pathname === '/manifest.webmanifest' ||
        url.pathname === '/sw.js');
    const { isRemoteClient } = guard(req, port, (r) =>
      isPublicStaticAsset
        ? remoteControl.isEnabled()
        : remoteControl.verifyToken(extractRequestToken(r, port)),
    );
    if (isRemoteClient) {
      const reqToken = extractRequestToken(req, port);
      if (reqToken && remoteControl.verifyToken(reqToken)) {
        const isHttps = req.headers['x-forwarded-proto'] === 'https';
        res.setHeader(
          'Set-Cookie',
          `agent_board_rc=${encodeURIComponent(reqToken)}; Path=/; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`,
        );
      }
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; media-src 'self' data: blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    if (req.method === 'GET' && url.pathname === '/api/ping') {
      res.end(JSON.stringify({ ok: true, ts: Date.now() }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      if (!initialized) {
        res.end(
          JSON.stringify({
            sessions: [],
            total: 0,
            nextCursor: null,
            sources: discovery.sources,
            initializing: true,
            error: scanError,
          }),
        );
        return;
      }
      let sessions = [...discovery.sessions.keys()]
        .map(view)
        .sort((a, b) => b.updatedAt - a.updatedAt || a.order - b.order);
      const archive = url.searchParams.get('archive');
      if (archive !== 'all') sessions = sessions.filter((s) => s.archived === (archive === 'true'));
      const provider = url.searchParams.get('provider');
      const state = url.searchParams.get('state');
      if (provider) sessions = sessions.filter((s) => s.provider === provider);
      if (state) sessions = sessions.filter((s) => s.execution === state || s.attention === state);
      const size = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? 12)));
      if (!Number.isInteger(size)) throw new HttpError(400, '分页大小无效');
      const token = url.searchParams.get('cursor');
      const offset = token
        ? events.cursor.decode<{ kind: string; offset: number }>(token)
        : { kind: 'list', offset: 0 };
      if (offset.kind !== 'list' || !Number.isSafeInteger(offset.offset) || offset.offset < 0)
        throw new HttpError(400, '列表游标无效');
      const pageSessions = sessions.slice(offset.offset, offset.offset + size);
      const pin = url.searchParams.get('pin');
      if (pin && offset.offset === 0 && !pageSessions.some((s) => s.id === pin)) {
        if (discovery.sessions.has(pin)) {
          pageSessions.unshift(view(pin));
        }
      }
      let extraSessions: SessionView[] | undefined;
      const rawIncludeIds = url.searchParams.get('includeIds');
      if (rawIncludeIds && offset.offset === 0) {
        const pageIdSet = new Set(pageSessions.map((s) => s.id));
        const requestedIds = rawIncludeIds
          .split(',')
          .map((x) => x.trim())
          .filter((x) => /^[a-f0-9]{24}$/.test(x))
          .slice(0, 60);
        const extras: SessionView[] = [];
        for (const reqId of requestedIds) {
          if (!pageIdSet.has(reqId) && discovery.sessions.has(reqId)) {
            pageIdSet.add(reqId);
            extras.push(view(reqId));
          }
        }
        if (extras.length > 0) extraSessions = extras;
      }
      res.end(
        JSON.stringify({
          sessions: pageSessions,
          ...(extraSessions ? { extraSessions } : {}),
          total: sessions.length,
          nextCursor:
            offset.offset + size < sessions.length
              ? events.cursor.encode({
                  kind: 'list',
                  offset: offset.offset + size,
                })
              : null,
          sources: discovery.sources,
          error: scanError,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const isBackgroundRole = url.searchParams.get('role') === 'background';
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      req.socket?.setNoDelay?.(true);
      req.socket?.setKeepAlive?.(true, 15000);
      res.flushHeaders();
      try {
        res.write(`:${' '.repeat(2048)}\n\n`);
        res.write('event: ready\ndata: {}\n\n');
        res.write(`event: progress\ndata: ${JSON.stringify(broadcaster.getState())}\n\n`);
      } catch {
        res.end();
        return;
      }
      clients.add(res);
      if (!isBackgroundRole) {
        viewerClients.add(res);
        broadcaster.onViewerConnected();
      }
      const heartbeat = setInterval(() => {
        try {
          res.write('event: ping\ndata: {}\n\n');
        } catch {
          cleanup();
        }
      }, 15000);
      const cleanup = () => {
        clients.delete(res);
        viewerClients.delete(res);
        clearInterval(heartbeat);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }
    if (url.pathname === '/api/broadcast') {
      if (req.method === 'GET') {
        const lang = url.searchParams.get('lang') ?? undefined;
        const st = await broadcaster.updateSettings({ locale: lang });
        res.end(JSON.stringify(st));
        return;
      }
      if (req.method === 'POST') {
        const body = await jsonBody(req);
        const st = await broadcaster.updateSettings({
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          channelPreference:
            body.channelPreference === 'auto' ||
            body.channelPreference === 'antigravity' ||
            body.channelPreference === 'codex' ||
            body.channelPreference === 'claude'
              ? body.channelPreference
              : undefined,
          locale: typeof body.locale === 'string' ? body.locale : undefined,
          refresh: Boolean(body.refresh),
        });
        res.end(JSON.stringify(st));
        return;
      }
      throw new HttpError(405, '播报接口不支持此方法');
    }
    const interaction = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/(interaction-capability|interaction)(?:\/(send|decision|interrupt))?$/);
    if (interaction) {
      const session = discovery.sessions.get(interaction[1]);
      if (!session) throw new HttpError(404, '原生会话不存在');
      if (req.method === 'GET' && !interaction[3]) {
        res.end(JSON.stringify(await interactions.view(session))); return;
      }
      if (req.method === 'POST' && interaction[2] === 'interaction' && interaction[3]) {
        const body = await jsonBody(req);
        const result = interaction[3] === 'send' ? await interactions.send(session, body)
          : interaction[3] === 'decision' ? await interactions.decision(session.id, body)
          : await interactions.interrupt(session.id, body);
        if (interaction[3] === 'send') {
          broadcast('change', {});
          broadcaster.notifySessionsChanged({ immediate: false });
          scheduleReconcile(120);
        }
        res.end(JSON.stringify(result)); return;
      }
      throw new HttpError(405, '交互操作不支持此方法');
    }
    const attachmentMatch = url.pathname.match(
      /^\/api\/(?:sessions\/([a-f0-9]{24})|(draft))\/attachments(?:\/(.+))?$/,
    );
    if (attachmentMatch) {
      const isDraft = !!attachmentMatch[2];
      let attachmentsDir: string;
      let urlPrefix: string;

      if (isDraft) {
        attachmentsDir = path.join(store.directory, 'attachments', 'draft');
        urlPrefix = '/api/draft/attachments';
      } else {
        const session = discovery.sessions.get(attachmentMatch[1]);
        if (!session) throw new HttpError(404, '原生会话不存在');
        attachmentsDir = path.join(store.directory, 'attachments', session.id);
        urlPrefix = `/api/sessions/${session.id}/attachments`;
      }
      await mkdir(attachmentsDir, { recursive: true });

      const subPath = attachmentMatch[3];
      if (req.method === 'POST' && !subPath) {
        const body = await jsonBody(req, 30 * 1024 * 1024);
        const { name, mimeType, data } = body;
        if (typeof name !== 'string' || !name.trim() || typeof data !== 'string' || !data) {
          throw new HttpError(400, '无效的文件数据');
        }
        const buffer = Buffer.from(data, 'base64');
        if (buffer.length > 25 * 1024 * 1024) {
          throw new HttpError(413, '文件大小超过 25MB 上限');
        }
        const cleanName = path.basename(name).replace(/[^\w.\-_\u4e00-\u9fa5]/g, '_');
        const fileId = `${Date.now()}_${randomBytes(4).toString('hex')}_${cleanName}`;
        const filePath = path.join(attachmentsDir, fileId);
        await writeFile(filePath, buffer);

        const attachment: InteractionAttachment = {
          id: fileId,
          name: path.basename(name),
          size: buffer.length,
          mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream',
          localPath: filePath,
          url: `${urlPrefix}/${encodeURIComponent(fileId)}`,
        };
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(attachment));
        return;
      }

      if ((req.method === 'GET' || req.method === 'DELETE') && subPath) {
        const fileName = decodeURIComponent(subPath);
        const resolved = path.resolve(attachmentsDir, fileName);
        const rel = path.relative(attachmentsDir, resolved);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
          throw new HttpError(403, '路径超出允许的来源目录');
        }
        if (!existsSync(resolved)) throw new HttpError(404, '未找到附件');
        const filePath = await contained(attachmentsDir, resolved);

        if (req.method === 'GET') {
          const mimeMap: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
            '.svg': 'image/svg+xml',
            '.pdf': 'application/pdf',
            '.txt': 'text/plain; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
          };
          const ext = path.extname(filePath).toLowerCase();
          res.setHeader('Content-Type', mimeMap[ext] ?? 'application/octet-stream');
          res.end(await readFile(filePath));
          return;
        }

        if (req.method === 'DELETE') {
          await unlink(filePath).catch(() => {});
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      }

      throw new HttpError(405, '附件操作不支持此方法');
    }
    const sessionImageMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/image$/);
    if (req.method === 'GET' && sessionImageMatch) {
      if (!initialized) await reconcile();
      const session = discovery.sessions.get(sessionImageMatch[1]);
      if (!session) throw new HttpError(404, '原生会话不存在');
      const rawParam = url.searchParams.get('path')?.trim() ?? '';
      if (!rawParam) throw new HttpError(400, '缺少图片路径参数');

      let candidate = rawParam.replace(/^<|>$/g, '').trim();
      if (/^file:\/\//i.test(candidate)) {
        try {
          const parsedUrl = new URL(candidate);
          candidate = decodeURIComponent(parsedUrl.pathname);
        } catch {
          candidate = candidate.replace(/^file:\/\/\/?/i, '');
          try {
            candidate = decodeURIComponent(candidate);
          } catch {}
        }
      } else {
        try {
          candidate = decodeURIComponent(candidate);
        } catch {}
      }
      candidate = candidate.replace(/[?#].*$/, '');
      if (process.platform === 'win32' && /^\/[A-Za-z]:[\/\\]/.test(candidate)) {
        candidate = candidate.slice(1);
      }

      const isWinDrive = /^[A-Za-z]:[\/\\]/.test(candidate);
      const resolvedPath =
        path.isAbsolute(candidate) || isWinDrive
          ? path.resolve(candidate)
          : path.resolve(session.cwd || process.cwd(), candidate);

      const imageMimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
        '.ico': 'image/x-icon',
        '.avif': 'image/avif',
      };
      const ext = path.extname(resolvedPath).toLowerCase();
      const mimeType = imageMimeMap[ext];
      if (!mimeType) {
        throw new HttpError(403, '仅允许读取受支持的图片格式');
      }
      if (!existsSync(resolvedPath)) {
        throw new HttpError(404, '未找到图片文件');
      }
      const st = await stat(resolvedPath);
      if (!st.isFile()) {
        throw new HttpError(404, '目标路径不是有效图片文件');
      }
      if (st.size > 50 * 1024 * 1024) {
        throw new HttpError(413, '图片文件超过 50MB 上限');
      }
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.end(await readFile(resolvedPath));
      return;
    }
    const match = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/events$/);
    if (req.method === 'GET' && match) {
      if (!initialized) await reconcile();
      let session = discovery.sessions.get(match[1]);
      if (!session) throw new HttpError(404, '原生会话不存在');

      let needsReconcile = false;
      for (const file of session.files) {
        try {
          const st = await stat(file.path);
          if (file.size !== st.size || file.mtime !== st.mtimeMs) {
            needsReconcile = true;
            break;
          }
        } catch {
          needsReconcile = true;
          break;
        }
      }
      const tPath =
        session.provider === 'antigravity' && !session.files.length
          ? path.join(
              antigravityHome,
              'brain',
              session.nativeId,
              '.system_generated',
              'logs',
              'transcript.jsonl',
            )
          : undefined;
      if (needsReconcile || (tPath && existsSync(tPath))) {
        session = (await discovery.refreshSession(session.id, tPath)) ?? session;
        scheduleReconcile(80);
      }

      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 100)));
      if (!Number.isInteger(limit)) throw new HttpError(400, '事件数量无效');
      if (!session.files.length) {
        if (session.provider === 'antigravity') {
          res.end(
            JSON.stringify({
              items: [],
              nextCursor: null,
              snapshotCursor: '',
              truncated: false,
              diagnostics: [],
            }),
          );
          return;
        }
        throw new HttpError(503, '原生来源不可用');
      }
      res.end(
        JSON.stringify(
          await events.page(session, url.searchParams.get('cursor') ?? undefined, limit),
        ),
      );
      return;
    }
    const mutation = url.pathname.match(
      /^\/api\/sessions\/([a-f0-9]{24})\/(read|archive|unarchive)$/,
    );
    if (req.method === 'POST' && mutation) {
      const body = await jsonBody(req);
      await reconcile();
      const session = discovery.sessions.get(mutation[1]);
      if (!session) throw new HttpError(404, '原生会话不存在');
      const meta = store.get(session.id)!;
      if (mutation[2] === 'unarchive') meta.archived = null;
      else {
        if (typeof body.cursor !== 'string')
          throw new HttpError(400, '请提交卡片实际显示的快照游标');
        const vector = events.snapshot(session, body.cursor);
        if (mutation[2] === 'read') meta.read = mergePosition(meta.read ?? {}, vector);
        else {
          meta.archived = vector;
          if (advanced(meta.observed, vector)) meta.archived = null;
        }
      }
      store.save(meta);
      broadcast('change', {});
      if (mutation[2] === 'archive' || mutation[2] === 'unarchive') {
        broadcaster.notifySessionsChanged({ immediate: false });
      }
      res.end(JSON.stringify(view(session.id)));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/system/cwd') {
      res.end(JSON.stringify({ cwd: process.cwd() }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/system/version') {
      const currentVersion = await resolveServerVersion();
      const shouldCheck = url.searchParams.get('check') === '1';
      if (!shouldCheck) {
        res.end(
          JSON.stringify({
            currentVersion,
            latestVersion: null,
            hasUpdate: false,
            releaseUrl: 'https://github.com/Useless-Lab-AI/agent-board/releases/latest',
            downloadUrl: null,
          }),
        );
        return;
      }

      try {
        const info = await fetchLatestReleaseInfo(currentVersion);
        serverUpdateState.currentVersion = currentVersion;
        serverUpdateState.latestVersion = info.latestVersion;
        serverUpdateState.releaseUrl = info.releaseUrl;
        serverUpdateState.downloadUrl = info.downloadUrl;
        if (serverUpdateState.status !== 'downloading' && serverUpdateState.status !== 'downloaded') {
          serverUpdateState.status = info.hasUpdate ? 'available' : 'not-available';
        }
        res.end(JSON.stringify(info));
      } catch (err) {
        res.end(
          JSON.stringify({
            currentVersion,
            latestVersion: null,
            hasUpdate: false,
            releaseUrl: 'https://github.com/Useless-Lab-AI/agent-board/releases/latest',
            downloadUrl: null,
            error: (err as Error).message,
          }),
        );
      }
      return;
    }
    if (url.pathname === '/api/system/update') {
      if (req.method === 'GET') {
        serverUpdateState.currentVersion = await resolveServerVersion();
        res.end(JSON.stringify(serverUpdateState));
        return;
      }
      if (req.method === 'POST') {
        const body = (await jsonBody(req)) as { action?: string };
        const action = body?.action ?? 'start';
        if (action === 'install') {
          const launched = launchServerDownloadedInstaller();
          res.end(JSON.stringify({ ok: launched, fallbackBrowser: !launched, ...serverUpdateState }));
          return;
        }
        const state = await startServerUpdateDownload();
        res.end(JSON.stringify(state));
        return;
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      if (!initialized) await reconcile();
      const savedRaw = store.getSetting('recent_projects');
      let savedProjects: Array<{ id: string; name: string; path: string; lastUsed?: number }> = [];
      if (savedRaw) {
        try {
          savedProjects = JSON.parse(savedRaw);
        } catch {}
      }

      const projectMap = new Map<
        string,
        { id: string; name: string; path: string; lastUsed?: number }
      >();

      for (const p of savedProjects) {
        if (!p || typeof p.path !== 'string') continue;
        const validPath = resolveValidProjectDir(p.path, true);
        if (!validPath) continue;
        const key = validPath.toLowerCase();
        const base = path.basename(validPath) || validPath;
        const existing = projectMap.get(key);
        if (existing) {
          existing.lastUsed = Math.max(existing.lastUsed ?? 0, p.lastUsed ?? 0);
          if (p.name && p.name !== base) existing.name = p.name;
        } else {
          projectMap.set(key, {
            id: validPath,
            name: p.name?.trim() || base,
            path: validPath,
            lastUsed: p.lastUsed ?? 0,
          });
        }
      }

      // Collect valid project directories from discovered sessions
      for (const s of discovery.sessions.values()) {
        if (!s.cwd || typeof s.cwd !== 'string' || !s.cwd.trim()) continue;
        const validPath = resolveValidProjectDir(s.cwd.trim(), true);
        if (!validPath) continue;
        const key = validPath.toLowerCase();
        const existing = projectMap.get(key);
        const sessionTime = s.createdAt ?? Date.now() - 10000;
        if (existing) {
          if (!existing.lastUsed && sessionTime) {
            existing.lastUsed = sessionTime;
          }
        } else {
          const base = path.basename(validPath) || validPath;
          projectMap.set(key, {
            id: validPath,
            name: base,
            path: validPath,
            lastUsed: sessionTime,
          });
        }
      }

      // Ensure system cwd is included
      const defaultCwd =
        resolveValidProjectDir(process.cwd(), false) ?? path.normalize(process.cwd());
      const defaultKey = defaultCwd.toLowerCase();
      if (!projectMap.has(defaultKey)) {
        projectMap.set(defaultKey, {
          id: defaultCwd,
          name: path.basename(defaultCwd) || defaultCwd,
          path: defaultCwd,
          lastUsed: 0,
        });
      }

      const projects = Array.from(projectMap.values()).sort(
        (a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0),
      );

      // Persist cleaned list back to store if savedRaw contained polluted entries
      if (savedRaw && savedProjects.length !== projects.length) {
        store.setSetting('recent_projects', JSON.stringify(projects.slice(0, 100)));
      }

      res.end(JSON.stringify({ projects, defaultCwd }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      const body = await jsonBody(req);
      if (Array.isArray(body.projects)) {
        const cleanedMap = new Map<
          string,
          { id: string; name: string; path: string; lastUsed?: number }
        >();
        for (const p of body.projects) {
          if (!p || typeof p.path !== 'string') continue;
          const validPath = resolveValidProjectDir(p.path, false);
          if (!validPath) continue;
          const key = validPath.toLowerCase();
          if (!cleanedMap.has(key)) {
            const base = path.basename(validPath) || validPath;
            cleanedMap.set(key, {
              id: validPath,
              name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : base,
              path: validPath,
              lastUsed: typeof p.lastUsed === 'number' ? p.lastUsed : 0,
            });
          }
        }
        store.setSetting(
          'recent_projects',
          JSON.stringify(Array.from(cleanedMap.values()).slice(0, 100)),
        );
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models') {
      const models = await getAvailableModels();
      res.end(JSON.stringify(models));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions/create') {
      const body = await jsonBody(req);
      const provider = typeof body.provider === 'string' ? body.provider : '';
      if (!['codex', 'claude', 'antigravity'].includes(provider)) {
        throw new HttpError(400, '无效的 Provider 类型');
      }
      try {
        const result = await createSession(
          {
            provider: provider as 'codex' | 'claude' | 'antigravity',
            cwd: typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined,
            prompt: typeof body.prompt === 'string' ? body.prompt : '',
            title: typeof body.title === 'string' ? body.title : undefined,
            model: typeof body.model === 'string' ? body.model : undefined,
            launchTerminal: body.launchTerminal === true,
            attachments: Array.isArray(body.attachments)
              ? (body.attachments as InteractionAttachment[])
              : undefined,
          },
          {
            antigravityHome,
            codexHome,
            claudeHome,
            discovery,
            reconcile,
            titles,
          },
        );
        if (result.ok && result.provider === 'antigravity' && result.nativeId) {
          agStatuses.set(result.nativeId, {
            state: 'RUNNING',
            reason: 'Antigravity 智能体正在启动执行',
          });
        } else if (result.ok && result.provider === 'claude' && result.nativeId) {
          statuses.set(result.nativeId, {
            state: 'RUNNING',
            reason: 'Claude Code 正在启动执行',
          });
        }
        if (result.ok && typeof body.cwd === 'string' && body.cwd.trim()) {
          try {
            const rawSaved = store.getSetting('recent_projects');
            let list: Array<{ id: string; name: string; path: string; lastUsed?: number }> =
              rawSaved ? JSON.parse(rawSaved) : [];
            const normalized = path.normalize(body.cwd.trim());
            const idx = list.findIndex(
              (p) => path.normalize(p.path).toLowerCase() === normalized.toLowerCase(),
            );
            if (idx >= 0) {
              list[idx].lastUsed = Date.now();
            } else {
              list.unshift({
                id: normalized,
                name: path.basename(normalized) || normalized,
                path: normalized,
                lastUsed: Date.now(),
              });
            }
            store.setSetting('recent_projects', JSON.stringify(list.slice(0, 100)));
          } catch {}
        }
        broadcast('change', {});
        broadcaster.notifySessionsChanged({ immediate: true });
        res.end(
          JSON.stringify({
            ...result,
            session: result.id && discovery.sessions.has(result.id) ? view(result.id) : null,
          }),
        );
        return;
      } catch (err: any) {
        throw new HttpError(500, err?.message || '创建会话失败');
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/remote-control') {
      res.end(JSON.stringify(remoteControl.getStatus(isRemoteClient)));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/remote-control') {
      const body = await jsonBody(req);
      if (isRemoteClient) {
        if (body.action === 'startTunnel') {
          await remoteControl.startTunnel();
          res.end(JSON.stringify(remoteControl.getStatus(true)));
          return;
        }
        if (body.action === 'restartTunnel') {
          await remoteControl.restartTunnel();
          res.end(JSON.stringify(remoteControl.getStatus(true)));
          return;
        }
        throw new HttpError(403, '远程设备不可修改远程控制设置');
      }
      if (typeof body.enabled === 'boolean') {
        remoteControl.setEnabled(body.enabled);
      }
      if (typeof body.deviceName === 'string') {
        remoteControl.setDeviceName(body.deviceName);
      }
      if (typeof body.customUrl === 'string') {
        remoteControl.setCustomUrl(body.customUrl);
      }
      if (body.action === 'rotateToken') {
        remoteControl.rotateToken();
      } else if (body.action === 'startTunnel') {
        await remoteControl.startTunnel();
      } else if (body.action === 'restartTunnel') {
        await remoteControl.restartTunnel();
      } else if (body.action === 'stopTunnel') {
        remoteControl.stopTunnel();
      }
      res.end(JSON.stringify(remoteControl.getStatus(false)));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/push/status') {
      res.end(
        JSON.stringify({
          publicKey: webPush.getPublicKey(),
          subscriptionCount: webPush.getSubscriptionCount(),
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/push/subscribe') {
      const body = await jsonBody(req);
      const sub = body.subscription as {
        endpoint: string;
        keys: { p256dh: string; auth: string };
      };
      const lang = typeof body.lang === 'string' ? body.lang : 'zh-CN';
      let subscriptionCount: number;
      try {
        subscriptionCount = webPush.subscribe(sub, lang);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      res.end(
        JSON.stringify({
          ok: true,
          publicKey: webPush.getPublicKey(),
          subscriptionCount,
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/push/unsubscribe') {
      const body = await jsonBody(req);
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
      if (!endpoint) throw new HttpError(400, '缺少推送订阅地址');
      const subscriptionCount = webPush.unsubscribe(endpoint);
      res.end(JSON.stringify({ ok: true, subscriptionCount }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/push/test') {
      const body = await jsonBody(req);
      const lang = typeof body.lang === 'string' ? body.lang : 'zh-CN';
      const testPayload = {
        title:
          lang === 'en-US'
            ? '🔔 Agent Board Push Enabled'
            : lang === 'ja-JP'
              ? '🔔 Agent Board プッシュ通知が有効です'
              : lang === 'zh-TW'
                ? '🔔 Agent Board 推送通知已開啟'
                : '🔔 Agent Board 推送通知已开启',
        body:
          lang === 'en-US'
            ? 'You will receive lock-screen alerts whenever an agent needs approval or input.'
            : lang === 'ja-JP'
              ? 'エージェントが承認や入力を必要とする際、ロック画面に通知が届きます。'
              : lang === 'zh-TW'
                ? '當代理需要確認批准或輸入回覆時，將向你的手機發送系統通知。'
                : '当代理需要确认批准或输入回复时，将向你的手机发送系统通知。',
        tag: 'agent-board-test',
        url: '/',
        requireInteraction: false,
      };
      const stats = await webPush.sendToAll(testPayload);
      res.end(JSON.stringify({ ok: true, ...stats }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/pwa/install.mobileconfig') {
      const reqToken = extractRequestToken(req, port);
      const rcStatus = remoteControl.getStatus(false);
      const baseOrigin =
        rcStatus.customUrl || rcStatus.primaryLanUrl || `http://127.0.0.1:${port}`;
      const targetUrl =
        reqToken && remoteControl.verifyToken(reqToken)
          ? `${baseOrigin}/?rc=${encodeURIComponent(reqToken)}`
          : `${baseOrigin}/`;
      const iconCandidates = [
        path.resolve(import.meta.dirname, '../../assets/icon.png'),
        path.resolve(import.meta.dirname, '../../build/icon.png'),
        path.resolve('assets/icon.png'),
        path.resolve('build/icon.png'),
      ];
      const iconFile = iconCandidates.find((p) => existsSync(p));
      const iconBase64 = iconFile ? (await readFile(iconFile)).toString('base64') : '';
      const escapeXml = (s: string) =>
        s
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      const webClipUuid = randomUUID().toUpperCase();
      const profileUuid = randomUUID().toUpperCase();
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>Precomposed</key>
      <true/>
      <key>Label</key>
      <string>Agent Board</string>
      <key>PayloadDescription</key>
      <string>Agent Board 桌面应用快捷入口</string>
      <key>PayloadDisplayName</key>
      <string>Agent Board</string>
      <key>PayloadIdentifier</key>
      <string>com.agentboard.webclip.${webClipUuid}</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>${webClipUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>URL</key>
      <string>${escapeXml(targetUrl)}</string>${
        iconBase64
          ? `\n      <key>Icon</key>\n      <data>${iconBase64}</data>`
          : ''
      }
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>将 Agent Board 一键安装为全屏手机桌面应用（自带免密授权）</string>
  <key>PayloadDisplayName</key>
  <string>Agent Board 桌面应用</string>
  <key>PayloadIdentifier</key>
  <string>com.agentboard.profile.${profileUuid}</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${profileUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>`;
      res.setHeader('Content-Type', 'application/x-apple-aspen-config; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="AgentBoard.mobileconfig"');
      res.end(plist);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/manifest.webmanifest') {
      const reqToken = extractRequestToken(req, port);
      const startUrl =
        reqToken && remoteControl.verifyToken(reqToken)
          ? `/?rc=${encodeURIComponent(reqToken)}`
          : '/';
      const iconQuery =
        reqToken && remoteControl.verifyToken(reqToken)
          ? `?rc=${encodeURIComponent(reqToken)}`
          : '';
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.end(
        JSON.stringify({
          id: '/',
          name: `${remoteControl.getDeviceName()} · Agent Board`,
          short_name: 'Agent Board',
          description: 'Multi-agent session remote control for Codex, Claude Code, and Antigravity',
          start_url: startUrl,
          scope: '/',
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#0d1210',
          theme_color: '#1c523e',
          icons: [
            {
              src: `/apple-touch-icon.png${iconQuery}`,
              sizes: '192x192 512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: `/apple-touch-icon.png${iconQuery}`,
              sizes: '192x192 512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
            {
              src: `/icon.svg${iconQuery}`,
              sizes: 'any',
              type: 'image/svg+xml',
              purpose: 'any',
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/sw.js') {
      const reqToken = extractRequestToken(req, port);
      const validToken = reqToken && remoteControl.verifyToken(reqToken) ? reqToken : '';
      const rcStatus = remoteControl.getStatus(false);
      const lanBase = rcStatus.customUrl || rcStatus.primaryLanUrl || '';
      const fallbackUrl =
        lanBase && validToken
          ? `${lanBase}/?rc=${encodeURIComponent(validToken)}`
          : lanBase
            ? `${lanBase}/`
            : '';
      const iconUrl = validToken
        ? `/apple-touch-icon.png?rc=${encodeURIComponent(validToken)}`
        : '/apple-touch-icon.png';
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Service-Worker-Allowed', '/');
      res.end(
        `const FALLBACK_URL = ${JSON.stringify(fallbackUrl)};
const AUTH_TOKEN = ${JSON.stringify(validToken)};
const ICON_URL = ${JSON.stringify(iconUrl)};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
function buildFallbackTarget(requestUrl) {
  if (!FALLBACK_URL) return '';
  try {
    const reqU = new URL(requestUrl);
    const fbU = new URL(FALLBACK_URL);
    if (fbU.origin === reqU.origin) return '';
    const session = reqU.searchParams.get('session');
    if (session) fbU.searchParams.set('session', session);
    return fbU.toString();
  } catch {
    return '';
  }
}
function isTransientGatewayStatus(status) {
  return status === 502 || status === 503 || status === 504 || status === 530;
}
function buildRecoveryResponse(target) {
  const lanBtn = target
    ? '<button id="lanBtn" style="padding:10px 16px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:transparent;color:#cbd5d1;font-size:14px;cursor:pointer">切换到局域网直连</button>'
    : '';
  const lanScript = target
    ? 'var lb=document.getElementById("lanBtn");if(lb)lb.onclick=function(){location.replace(' + JSON.stringify(target) + ');};'
    : '';
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Board 连接恢复中</title></head>' +
    '<body style="background:#0d1210;color:#e6ebe8;font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box">' +
    '<div style="max-width:380px;width:100%;background:#151c19;border:1px solid rgba(255,255,255,0.1);border-radius:14px;padding:24px;text-align:center">' +
    '<div style="font-size:17px;font-weight:600;margin-bottom:8px">连接暂时中断，正在等待恢复...</div>' +
    '<div style="font-size:13px;color:#9aa7a1;line-height:1.6;margin-bottom:18px">公网隧道可能正在自动重连，网络恢复后页面会自动刷新。若电脑端重启隧道后更换了新地址，请重新扫码连接。</div>' +
    '<div style="display:flex;flex-direction:column;gap:10px">' +
    '<button onclick="location.reload()" style="padding:10px 16px;border-radius:8px;border:none;background:#2ea043;color:#fff;font-size:14px;font-weight:600;cursor:pointer">↻ 立即重试连接</button>' +
    lanBtn +
    '</div></div>' +
    '<script>' +
    lanScript +
    'setInterval(function(){fetch("/api/ping",{cache:"no-store"}).then(function(r){if(r.ok)location.reload();}).catch(function(){});},2500);' +
    '</script></body></html>';
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') {
    const target = buildFallbackTarget(event.request.url);
    event.respondWith(
      (async () => {
        try {
          const first = await fetch(event.request);
          if (!isTransientGatewayStatus(first.status)) return first;
        } catch {}
        await new Promise((r) => setTimeout(r, 600));
        try {
          const second = await fetch(event.request);
          if (!isTransientGatewayStatus(second.status)) return second;
        } catch {}
        return buildRecoveryResponse(target);
      })()
    );
  }
});
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Agent Board', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Agent Board';
  const options = {
    body: data.body || '',
    icon: data.icon || ICON_URL,
    badge: data.badge || ICON_URL,
    tag: data.tag || 'agent-board-push',
    renotify: true,
    requireInteraction: Boolean(data.requireInteraction),
    vibrate: [200, 100, 200],
    data: {
      url: data.url || '/',
      sessionId: data.sessionId || null,
    },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetData = event.notification.data || {};
  const sessionId = targetData.sessionId || null;
  let rawUrl = targetData.url || '/';
  try {
    const u = new URL(rawUrl, self.location.origin);
    if (AUTH_TOKEN && !u.searchParams.get('rc')) {
      u.searchParams.set('rc', AUTH_TOKEN);
    }
    if (sessionId && !u.searchParams.get('session')) {
      u.searchParams.set('session', sessionId);
    }
    rawUrl = u.pathname + u.search + u.hash;
  } catch {}
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          if (sessionId) {
            client.postMessage({ type: 'agent-board:open-session', sessionId });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(rawUrl);
      }
    })
  );
});
`,
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/icon.svg') {
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      const svgCandidates = [
        path.resolve(import.meta.dirname, '../../assets/icon.svg'),
        path.resolve('assets/icon.svg'),
      ];
      const svgFile = svgCandidates.find((p) => existsSync(p));
      if (svgFile) {
        res.end(await readFile(svgFile));
        return;
      }
      res.end(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" fill="none">
  <g stroke="#0C0C0E" stroke-opacity="0.6" stroke-linecap="round" stroke-linejoin="round" fill="none">
    <path d="M 408 228 A 54 58 0 0 1 408 336" stroke-width="44"/>
    <path d="M 92 214 A 18 18 0 0 1 110 196 L 350 196 A 18 18 0 0 1 368 214 C 368 368, 312 414, 230 414 C 148 414, 92 368, 92 214 Z" stroke-width="14"/>
    <path d="M 196 152 C 150 100, 252 72, 206 24" stroke-width="42"/>
    <path d="M 272 152 C 236 110, 316 84, 280 42" stroke-width="38"/>
    <line x1="114" y1="468" x2="346" y2="468" stroke-width="44"/>
  </g>
  <path d="M 408 228 A 54 58 0 0 1 408 336" stroke="#949290" stroke-width="32" stroke-linecap="round"/>
  <path d="M 92 214 A 18 18 0 0 1 110 196 L 350 196 A 18 18 0 0 1 368 214 C 368 368, 312 414, 230 414 C 148 414, 92 368, 92 214 Z" fill="#FFFFFF"/>
  <path d="M 196 152 C 150 100, 252 72, 206 24" stroke="#FFFFFF" stroke-width="30" stroke-linecap="round"/>
  <path d="M 272 152 C 236 110, 316 84, 280 42" stroke="#949290" stroke-width="26" stroke-linecap="round"/>
  <line x1="114" y1="468" x2="346" y2="468" stroke="#949290" stroke-width="32" stroke-linecap="round"/>
</svg>`,
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/apple-touch-icon.png') {
      const iconCandidates = [
        path.resolve(import.meta.dirname, '../../assets/icon.png'),
        path.resolve(import.meta.dirname, '../../build/icon.png'),
        path.resolve('assets/icon.png'),
        path.resolve('build/icon.png'),
      ];
      const iconFile = iconCandidates.find((p) => existsSync(p));
      if (iconFile) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(await readFile(iconFile));
        return;
      }
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const defaultWebDir = path.resolve(import.meta.dirname, '../web');
      const root = process.env.AGENT_BOARD_WEB_DIR ? path.resolve(process.env.AGENT_BOARD_WEB_DIR) : (existsSync(defaultWebDir) ? defaultWebDir : path.resolve('dist/web'));
      const requested =
        url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\//, '');
      try {
        const file = await contained(root, path.resolve(root, requested));
        const ext = path.extname(file);
        const type: Record<string, string> = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'text/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.png': 'image/png',
          '.ico': 'image/x-icon',
          '.webmanifest': 'application/manifest+json; charset=utf-8',
        };
        if (!type[ext]) throw new HttpError(404, '未找到静态资源');
        res.setHeader('Content-Type', type[ext]);
        if (url.pathname.startsWith('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
        let bodyBuf = await readFile(file);
        if (requested === 'index.html') {
          const reqToken = extractRequestToken(req, port);
          if (reqToken && remoteControl.verifyToken(reqToken)) {
            const htmlStr = bodyBuf
              .toString('utf8')
              .replace(
                'href="/manifest.webmanifest"',
                `href="/manifest.webmanifest?rc=${encodeURIComponent(reqToken)}"`,
              );
            bodyBuf = Buffer.from(htmlStr, 'utf8');
          }
        }
        const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
        if (
          acceptEncoding.includes('gzip') &&
          (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.svg' || ext === '.webmanifest')
        ) {
          res.setHeader('Content-Encoding', 'gzip');
          res.end(gzipSync(bodyBuf));
          return;
        }
        res.end(bodyBuf);
        return;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(404, '网页尚未构建，请先运行 npm run build');
      }
    }
    throw new HttpError(404, '未找到会话或接口');
  } catch (error) {
    res.statusCode = error instanceof HttpError ? error.status : 500;
    res.end(
      JSON.stringify({
        error:
          error instanceof HttpError ? error.message : '服务读取失败，请检查来源与应用数据目录',
      }),
    );
  }
});
// Keep-alive timeout must exceed cloudflared / SSH reverse-proxy idle reuse (~60s)
// to prevent 502 Bad Gateway race conditions when reusing pooled connections.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.listen(port, listenHost, () => {
  console.log(`Agent Board: http://127.0.0.1:${port}`);
  void getAvailableModels().catch(() => {});
});
async function shutdown() {
  clearInterval(interval);
  clearInterval(activityInterval);
  if (reconcileDebounce) clearTimeout(reconcileDebounce);
  for (const w of rootWatchers) {
    try {
      w.close();
    } catch {}
  }
  for (const client of clients) client.end();
  broadcaster.close();
  remoteControl.stopTunnel();
  server.close();
  await interactions.close();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('disconnect', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('uncaughtException', (err) => {
  console.error('[Agent Board] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Agent Board] Unhandled rejection:', reason);
});
