const REMOTE_TOKEN_STORAGE_KEY = 'agent_board_rc_token';
const LAN_ORIGIN_STORAGE_KEY = 'agent_board_lan_origin';

function isPrivateLanOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
        u.hostname,
      ) || u.hostname.endsWith('.ts.net')
    );
  } catch {
    return false;
  }
}

export function isTunnelHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    /(\.lhr\.life|\.trycloudflare\.com|\.ngrok-free\.app|\.ngrok\.io|\.loca\.lt)$/i.test(
      window.location.hostname,
    )
  );
}

export function saveLanOrigin(origin: string | null | undefined): void {
  if (typeof window === 'undefined' || !origin) return;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      localStorage.setItem(LAN_ORIGIN_STORAGE_KEY, u.origin);
    }
  } catch {}
}

export function getSavedLanOrigin(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem(LAN_ORIGIN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function readCookieToken(): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const raw = document.cookie || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      if (name === 'agent_board_rc') {
        const value = decodeURIComponent(part.slice(idx + 1).trim());
        if (value) return value;
      }
    }
  } catch {}
  return null;
}

function persistRemoteToken(clean: string): void {
  try {
    localStorage.setItem(REMOTE_TOKEN_STORAGE_KEY, clean);
  } catch {}
  try {
    const secure =
      typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `agent_board_rc=${encodeURIComponent(clean)}; path=/; max-age=2592000; SameSite=Lax${secure}`;
  } catch {}
}

function initRemoteToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const lanParam = params.get('lan');
    if (lanParam) {
      saveLanOrigin(lanParam);
    } else if (isPrivateLanOrigin(window.location.origin)) {
      saveLanOrigin(window.location.origin);
    }

    const urlToken = params.get('rc') ?? params.get('token');
    if (urlToken && urlToken.trim()) {
      const clean = urlToken.trim();
      persistRemoteToken(clean);
      return clean;
    }

    let stored: string | null = null;
    try {
      stored = localStorage.getItem(REMOTE_TOKEN_STORAGE_KEY);
    } catch {}
    const resolved = (stored && stored.trim()) || readCookieToken();
    if (resolved && resolved.trim()) {
      const clean = resolved.trim();
      persistRemoteToken(clean);
      // Keep ?rc= in URL on non-loopback hosts so iOS Safari "Add to Home Screen" bookmarks the token
      const isLoopback =
        window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
      if (!isLoopback && !params.get('rc')) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set('rc', clean);
        window.history.replaceState(null, '', nextUrl.toString());
      }
      return clean;
    }
  } catch {}
  return null;
}

let cachedRemoteToken = initRemoteToken();

export function getRemoteToken(): string | null {
  if (cachedRemoteToken) return cachedRemoteToken;
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('rc') ?? params.get('token');
    if (fromUrl && fromUrl.trim()) {
      cachedRemoteToken = fromUrl.trim();
      persistRemoteToken(cachedRemoteToken);
      return cachedRemoteToken;
    }
  } catch {}
  try {
    const fromStorage = localStorage.getItem(REMOTE_TOKEN_STORAGE_KEY);
    if (fromStorage && fromStorage.trim()) {
      cachedRemoteToken = fromStorage.trim();
      return cachedRemoteToken;
    }
  } catch {}
  const fromCookie = readCookieToken();
  if (fromCookie && fromCookie.trim()) {
    cachedRemoteToken = fromCookie.trim();
    return cachedRemoteToken;
  }
  return null;
}

export function withRemoteAuthUrl(url: string): string {
  const token = getRemoteToken();
  if (!token) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}rc=${encodeURIComponent(token)}`;
}

function isRawNetworkError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err ?? '');
  return (
    /failed to fetch/i.test(msg) ||
    /load failed/i.test(msg) ||
    /networkerror/i.test(msg) ||
    /fetch failed/i.test(msg)
  );
}

const REQUEST_TIMEOUT_MARKER = '__AGENT_BOARD_TIMEOUT__';

function isTimeoutError(err: unknown): boolean {
  return ((err as any)?.code ?? '') === REQUEST_TIMEOUT_MARKER;
}

function isAuthoritativeDeadTunnel(status: number, rawText: string, isJson: boolean): boolean {
  if (isJson) return false;
  const trimmed = rawText.trim();
  if (/^no tunnel$/i.test(trimmed)) return true;
  if (/no tunnel here|tunnel .* not found|error 1033|argo tunnel error/i.test(trimmed)) {
    return true;
  }
  if (isTunnelHost() && status === 530) return true;
  return false;
}

function isTransientGatewayStatus(status: number, rawText: string, isJson: boolean): boolean {
  if (isJson || isAuthoritativeDeadTunnel(status, rawText, isJson)) return false;
  return (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 521 ||
    status === 522 ||
    status === 524
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function request<T>(url: string, body?: unknown, timeoutMs?: number): Promise<T> {
  const token = getRemoteToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['X-Agent-Board-Token'] = token;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-Agent-Board'] = '1';
  }
  const tunnel = isTunnelHost();
  const isGet = body === undefined;
  const effectiveTimeout = timeoutMs ?? (isGet ? (tunnel ? 12000 : 15000) : 30000);

  const attemptFetch = async (): Promise<{ response: Response; rawText: string }> => {
    const controller = effectiveTimeout > 0 ? new AbortController() : undefined;
    let timedOut = false;
    const timer =
      controller && effectiveTimeout > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, effectiveTimeout)
        : undefined;
    try {
      const init: RequestInit = {
        cache: 'no-store',
      };
      if (Object.keys(headers).length > 0) {
        init.headers = headers;
      }
      if (!isGet) {
        init.method = 'POST';
        init.body = JSON.stringify(body);
      }
      if (controller) {
        init.signal = controller.signal;
      }
      const response = await fetch(url, init);
      const rawText = await response.text();
      return { response, rawText };
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error(
          tunnel ? '公网隧道响应超时，请点击重试连接' : '请求超时，请稍后重试',
        );
        (timeoutErr as any).code = REQUEST_TIMEOUT_MARKER;
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const desktopApi = typeof window !== 'undefined' ? (window as any).agentBoardDesktop : null;
  const hasDesktopEnsure = !tunnel && desktopApi && typeof desktopApi.ensureServer === 'function';
  const maxAttempts = isGet ? 3 : 2;
  const retryDelays = isGet ? [350, 900] : [400];

  let response!: Response;
  let rawText = '';
  let result: any = null;
  let isJson = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      ({ response, rawText } = await attemptFetch());
    } catch (err) {
      const rawNet = isRawNetworkError(err);
      const timedOut = isTimeoutError(err);
      const canRetry =
        attempt + 1 < maxAttempts &&
        (rawNet || (isGet && timedOut && attempt === 0));

      if (canRetry) {
        if (rawNet && hasDesktopEnsure) {
          try {
            await desktopApi.ensureServer();
          } catch {}
        }
        await sleep(retryDelays[attempt] ?? 500);
        continue;
      }

      if (rawNet) {
        throw new Error(
          tunnel
            ? '公网隧道连接波动或暂时中断，请点击重试连接'
            : '无法连接到本地服务 (Failed to fetch)，请检查后台服务是否运行或网络连接',
        );
      }
      throw err;
    }

    result = null;
    isJson = false;
    if (rawText) {
      try {
        result = JSON.parse(rawText);
        isJson = true;
      } catch {
        isJson = false;
      }
    }

    if (
      isGet &&
      attempt + 1 < maxAttempts &&
      isTransientGatewayStatus(response.status, rawText, isJson)
    ) {
      await sleep(retryDelays[attempt] ?? 600);
      continue;
    }

    break;
  }

  if (!isJson || !response.ok) {
    const trimmed = rawText.trim();
    if (isAuthoritativeDeadTunnel(response.status, rawText, isJson)) {
      throw new Error(
        '当前公网隧道地址已失效（服务端隧道已断开或已更换地址），请在电脑端检查隧道或重新扫码连接',
      );
    }

    if (tunnel && isTransientGatewayStatus(response.status, rawText, isJson)) {
      throw new Error(`公网隧道网关暂时不可用 (${response.status})，请点击重试连接`);
    }

    if (isJson && result && typeof result.error === 'string' && result.error) {
      throw new Error(result.error);
    }

    if (!response.ok) {
      const snippet =
        !isJson && trimmed && !trimmed.startsWith('<') ? `: ${trimmed.slice(0, 80)}` : '';
      throw new Error(`请求失败 (${response.status}${snippet})`);
    }

    if (tunnel) {
      throw new Error('公网隧道返回了异常响应，请点击重试连接或重新扫码');
    }

    throw new Error('服务返回了非 JSON 响应，请检查网络连接或刷新页面重试');
  }

  return result as T;
}

export interface ServerEventSubscription {
  onOpen?: () => void;
  onError?: () => void;
  events?: Record<string, (event: MessageEvent) => void>;
}

const KNOWN_SSE_EVENTS = [
  'ready',
  'ping',
  'change',
  'interaction',
  'progress',
  'remote_control',
] as const;

const subscribers = new Set<ServerEventSubscription>();
let sharedStream: EventSource | null = null;
let sharedStreamConnected = false;
let lastStreamActivityAt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let attachedEventNames = new Set<string>();
let lifecycleBound = false;

function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSharedStream(): void {
  clearReconnectTimer();
  if (sharedStream) {
    try {
      sharedStream.close();
    } catch {}
    sharedStream = null;
  }
  attachedEventNames = new Set<string>();
}

function attachEventDispatcher(stream: EventSource, eventName: string): void {
  if (attachedEventNames.has(eventName)) return;
  attachedEventNames.add(eventName);
  stream.addEventListener(eventName, (ev) => {
    if (sharedStream !== stream) return;
    lastStreamActivityAt = Date.now();
    if (!sharedStreamConnected) {
      sharedStreamConnected = true;
      reconnectAttempt = 0;
      for (const sub of subscribers) {
        try {
          sub.onOpen?.();
        } catch {}
      }
    }
    if (eventName === 'ping' || eventName === 'ready') return;
    const msg = ev as MessageEvent;
    for (const sub of subscribers) {
      const handler = sub.events?.[eventName];
      if (handler) {
        try {
          handler(msg);
        } catch {}
      }
    }
  });
}

function scheduleStreamReconnect(immediate = false): void {
  if (subscribers.size === 0 || typeof window === 'undefined') return;
  if (immediate) {
    reconnectAttempt = 0;
    closeSharedStream();
    openSharedStream();
    return;
  }
  if (reconnectTimer) return;
  const delays = [1200, 2500, 5000, 8000];
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (subscribers.size === 0) return;
    if (sharedStream && sharedStream.readyState === EventSource.OPEN && sharedStreamConnected) {
      return;
    }
    closeSharedStream();
    openSharedStream();
  }, delay);
}

function openSharedStream(): void {
  if (typeof window === 'undefined' || subscribers.size === 0) return;
  if (
    sharedStream &&
    (sharedStream.readyState === EventSource.OPEN ||
      sharedStream.readyState === EventSource.CONNECTING)
  ) {
    for (const sub of subscribers) {
      if (sub.events) {
        for (const name of Object.keys(sub.events)) {
          attachEventDispatcher(sharedStream, name);
        }
      }
    }
    return;
  }

  closeSharedStream();
  const stream = new EventSource(withRemoteAuthUrl('/api/events'));
  sharedStream = stream;
  lastStreamActivityAt = Date.now();

  for (const name of KNOWN_SSE_EVENTS) {
    attachEventDispatcher(stream, name);
  }
  for (const sub of subscribers) {
    if (sub.events) {
      for (const name of Object.keys(sub.events)) {
        attachEventDispatcher(stream, name);
      }
    }
  }

  stream.onopen = () => {
    if (sharedStream !== stream) return;
    clearReconnectTimer();
    lastStreamActivityAt = Date.now();
    sharedStreamConnected = true;
    reconnectAttempt = 0;
    for (const sub of subscribers) {
      try {
        sub.onOpen?.();
      } catch {}
    }
  };

  stream.onerror = () => {
    if (sharedStream !== stream) return;
    sharedStreamConnected = false;
    for (const sub of subscribers) {
      try {
        sub.onError?.();
      } catch {}
    }
    // EventSource permanently enters CLOSED on HTTP 502/503/504/530 and never auto-retries;
    // even in CONNECTING, tunnel/5G switches can leave half-open sockets stuck indefinitely.
    if (stream.readyState === EventSource.CLOSED) {
      closeSharedStream();
    }
    scheduleStreamReconnect(false);
  };
}

function ensureLifecycleWatchers(): void {
  if (typeof window === 'undefined') return;
  if (!watchdogTimer) {
    watchdogTimer = setInterval(() => {
      if (subscribers.size === 0) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      const isClosed = !sharedStream || sharedStream.readyState === EventSource.CLOSED;
      // Server emits `event: ping` every 15s; >35s silence means a half-open zombie socket
      const isStale = now - lastStreamActivityAt > 35000;
      if (isClosed || isStale) {
        scheduleStreamReconnect(true);
      }
    }, 10000);
  }

  if (!lifecycleBound) {
    lifecycleBound = true;
    window.addEventListener('online', () => {
      if (subscribers.size > 0) {
        scheduleStreamReconnect(true);
      }
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (subscribers.size === 0 || document.visibilityState !== 'visible') return;
        const stale = Date.now() - lastStreamActivityAt > 18000;
        if (!sharedStreamConnected || !sharedStream || sharedStream.readyState !== EventSource.OPEN || stale) {
          scheduleStreamReconnect(true);
        }
      });
    }
  }
}

export function forceReconnectEventStream(): void {
  if (subscribers.size === 0) return;
  scheduleStreamReconnect(true);
}

export function subscribeServerEvents(subscription: ServerEventSubscription): () => void {
  subscribers.add(subscription);
  ensureLifecycleWatchers();
  openSharedStream();
  if (sharedStreamConnected) {
    queueMicrotask(() => {
      if (subscribers.has(subscription) && sharedStreamConnected) {
        try {
          subscription.onOpen?.();
        } catch {}
      }
    });
  }
  return () => {
    subscribers.delete(subscription);
    if (subscribers.size === 0) {
      sharedStreamConnected = false;
      closeSharedStream();
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    }
  };
}

// Limit concurrent transcript reads when many cards become visible together.
let active = 0;
const waiting: (() => void)[] = [];
export async function readPage<T>(url: string): Promise<T> {
  const maxConcurrent = isTunnelHost() ? 2 : 4;
  if (active >= maxConcurrent) await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
  try {
    return await request<T>(url, undefined, 15000);
  } finally {
    active--;
    waiting.shift()?.();
  }
}
