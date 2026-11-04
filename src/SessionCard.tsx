import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type {
  Attention,
  DisplayEvent,
  EventPage,
  Execution,
  SessionView,
} from '../shared/types.js';
import { isTunnelHost, readPage, request } from './api.js';
import { InteractionPanel } from './InteractionPanel.js';
import { ToolEventView } from './ToolEventView.js';
import { MarkdownCodeBlock } from './MarkdownCodeBlock.js';
import {
  MarkdownImageCard,
  MarkdownImageChipLink,
  MarkdownImageLightbox,
  extractMarkdownImageSlides,
  isMarkdownImageLink,
  normalizeMarkdownImages,
  resolveMarkdownImageUrl,
  type LightboxSlideItem,
} from './MarkdownImageCard.js';
import { CopyButton } from './CopyButton.js';
import { useI18n } from './i18n/index.js';
import { playSound } from './sound.js';
import { AgentLogo } from './AgentLogo.js';
import { TaskAgeBadge, getFreshnessInfo } from './TaskAgeBadge.js';
import {
  getPathBasename,
  isNonProjectPath,
  normalizePath,
  STORAGE_PROJECTS_KEY,
  type ProjectItem,
} from './NewSessionModal.js';
import styles from './Board.module.css';

function resolveProjectDisplay(cwd?: string): { name: string; path: string } | null {
  if (!cwd || !cwd.trim()) return null;
  const cleanPath = cwd.trim().replace(/\\\\/g, '\\');
  if (isNonProjectPath(cleanPath)) return null;
  const norm = normalizePath(cleanPath);
  try {
    const raw = localStorage.getItem(STORAGE_PROJECTS_KEY);
    if (raw) {
      const list = JSON.parse(raw) as ProjectItem[];
      const matched =
        list.find((p) => p.path && normalizePath(p.path) === norm) ??
        list.find((p) => p.path && norm.startsWith(`${normalizePath(p.path)}\\`));
      if (matched && matched.name) {
        return { name: matched.name, path: matched.path || cleanPath };
      }
    }
  } catch {}
  const base = getPathBasename(cleanPath);
  return { name: base || cleanPath, path: cleanPath };
}

function extractPreviewSnippet(
  items: DisplayEvent[] | undefined,
  fallbackReason: string,
): { roleIcon: string; text: string } {
  if (items && items.length > 0) {
    for (let i = items.length - 1; i >= 0; i--) {
      const ev = items[i];
      if (!ev || !ev.text || !ev.text.trim()) continue;
      if (ev.role === 'notice') continue;
      let cleaned = ev.text
        .replace(/```[\s\S]*?```/g, ' [代码] ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[(?:图片|Image):\s*[^\]]+\]/g, '[图片]')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^[#>*\-\d.]+\s+/gm, '')
        .replace(/[*_~]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) continue;
      if (cleaned.length > 100) {
        cleaned = cleaned.slice(0, 100) + '…';
      }
      const roleIcon = ev.role === 'user' ? '👤' : ev.role === 'tool' ? '🔧' : '🤖';
      return { roleIcon, text: cleaned };
    }
  }
  return { roleIcon: '', text: fallbackReason };
}

function EventContent({
  sessionId,
  event,
  defaultOpenTool = false,
  onQuickInteract,
}: {
  sessionId: string;
  event: DisplayEvent;
  defaultOpenTool?: boolean;
  onQuickInteract?: () => void;
}) {
  const { t, tr, formatTime } = useI18n();
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    index: number;
    slides: LightboxSlideItem[];
    portalRoot: HTMLElement | null;
  }>({ open: false, index: 0, slides: [], portalRoot: null });

  if (event.role === 'tool') {
    return (
      <div className={styles.event} data-role={event.role} data-event-id={event.id}>
        <ToolEventView
          event={event}
          defaultOpen={defaultOpenTool}
          onQuickInteract={onQuickInteract}
        />
      </div>
    );
  }

  if (event.role === 'notice') {
    return (
      <div className={styles.event} data-role={event.role} data-event-id={event.id}>
        <p className={styles.recordNotice}>ℹ️ {tr(event.text)}</p>
      </div>
    );
  }

  const inlineDataImages: string[] = [];
  const textWithoutDataImages = event.text
    .replace(/\[(?:图片|Image):\s*(data:image\/[^\]]+)\]/gi, (_m, dataUri: string) => {
      inlineDataImages.push(dataUri.trim());
      return '';
    })
    .trim();

  const normalizedText = normalizeMarkdownImages(textWithoutDataImages);
  const mdSlides = extractMarkdownImageSlides(normalizedText, sessionId);
  const dataSlides: LightboxSlideItem[] = inlineDataImages.map((src, idx) => {
    const title = inlineDataImages.length > 1 ? `附加图片 #${idx + 1}` : '附加图片';
    return {
      src,
      alt: title,
      title,
      download: { url: src, filename: `image-${idx + 1}.png` },
    };
  });
  const slides = [...mdSlides, ...dataSlides];

  const handleOpenPreview = (
    src: string,
    alt: string | undefined,
    ev: React.MouseEvent<HTMLElement>,
  ) => {
    const parentDialog = ev.currentTarget.closest('dialog[open]') as HTMLElement | null;
    const idx = slides.findIndex((s) => s.src === src);
    if (idx >= 0) {
      setLightboxState({
        open: true,
        index: idx,
        slides,
        portalRoot: parentDialog,
      });
    } else {
      const title = alt?.trim() || '图片预览';
      setLightboxState({
        open: true,
        index: 0,
        slides: [{ src, alt: title, title, download: { url: src, filename: 'image.png' } }],
        portalRoot: parentDialog,
      });
    }
  };

  return (
    <div className={styles.event} data-role={event.role} data-event-id={event.id}>
      <div className={styles.eventLabel}>
        <span className={styles.eventRole}>
          {event.label ? tr(event.label) : t.card.roles[event.role]}
        </span>
        <div className={styles.eventMeta}>
          {event.timestamp && (
            <time>
              {formatTime(event.timestamp)}
            </time>
          )}
          {textWithoutDataImages && (
            <CopyButton
              text={textWithoutDataImages}
              label={t.card.copyMessage}
              copiedLabel={t.common.copied}
              variant="message"
            />
          )}
        </div>
      </div>
      <div className={styles.markdown}>
        {normalizedText && (
          <Markdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            urlTransform={(url) => (/^\s*(javascript|vbscript):/i.test(url) ? '' : url)}
            components={{
              pre: ({ children, ...props }) => (
                <MarkdownCodeBlock {...props}>{children}</MarkdownCodeBlock>
              ),
              img: ({ src, alt }) => {
                const resolved = resolveMarkdownImageUrl(src, sessionId);
                return (
                  <MarkdownImageCard
                    src={resolved}
                    alt={alt}
                    fallbackText={t.card.imageNotLoaded(alt)}
                    onPreview={handleOpenPreview}
                  />
                );
              },
              a: ({ href, children }) => {
                if (isMarkdownImageLink(href)) {
                  const resolved = resolveMarkdownImageUrl(href, sessionId);
                  const labelText =
                    typeof children === 'string'
                      ? children
                      : Array.isArray(children)
                        ? children.map((c) => (typeof c === 'string' ? c : '')).join('')
                        : '';
                  return (
                    <MarkdownImageChipLink
                      src={resolved}
                      label={labelText.trim() || '图片预览'}
                      onPreview={handleOpenPreview}
                    >
                      {children}
                    </MarkdownImageChipLink>
                  );
                }
                return /^https?:\/\//i.test(href ?? '') ? (
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {children} ↗
                  </a>
                ) : (
                  <span>{children}</span>
                );
              },
            }}
          >
            {normalizedText}
          </Markdown>
        )}
        {dataSlides.map((slide, idx) => (
          <MarkdownImageCard
            key={idx}
            src={slide.src}
            alt={slide.alt}
            fallbackText={t.card.imageNotLoaded(slide.alt)}
            onPreview={handleOpenPreview}
          />
        ))}
        <MarkdownImageLightbox
          open={lightboxState.open}
          index={lightboxState.index}
          slides={lightboxState.slides}
          portalRoot={lightboxState.portalRoot}
          onClose={() => setLightboxState((prev) => ({ ...prev, open: false }))}
        />
      </div>
    </div>
  );
}

export function SessionCard({
  session,
  onChange,
  newlyDiscovered,
  autoExpand,
  onExpandChange,
  initialPrompt,
  onOpenRemote,
}: {
  session: SessionView;
  newlyDiscovered: boolean;
  onChange: (action?: 'read' | 'archive' | 'unarchive') => Promise<void> | void;
  autoExpand?: boolean;
  onExpandChange?: (expanded: boolean) => void;
  initialPrompt?: string;
  onOpenRemote?: (session: SessionView) => void;
}) {
  const { t, tr, locale } = useI18n();
  const sessionTitle = tr(session.title);
  const sessionReason = tr(session.stateReason);
  const [page, setPage] = useState<EventPage>();
  const initTimestampRef = useRef(new Date().toISOString());
  const [optimisticEvents, setOptimisticEvents] = useState<DisplayEvent[]>(() => {
    if (initialPrompt && initialPrompt.trim()) {
      return [
        {
          id: `optimistic-init-${Date.now()}`,
          role: 'user',
          text: initialPrompt.trim(),
          timestamp: initTimestampRef.current,
        },
      ];
    }
    return [];
  });

  const [isGenerating, setIsGenerating] = useState(() =>
    Boolean((initialPrompt && initialPrompt.trim()) || session.execution === 'RUNNING'),
  );
  const [error, setError] = useState('');
  const [reloading, setReloading] = useState(false);
  const [errorPulse, setErrorPulse] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<EventPage>();
  const [expanded, setExpanded] = useState(() => Boolean(autoExpand));

  useEffect(() => {
    if (autoExpand) {
      setExpanded(true);
    }
  }, [autoExpand]);
  const [isArchiving, setIsArchiving] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const modalScroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const modalContent = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialog.current;
    if (!el || !expanded) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const handleBackdropClick = (event: MouseEvent) => {
      if (document.querySelector('.yarl__root')) return;
      if (event.target !== el) return;
      const rect = el.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      ) {
        el.close();
      }
    };
    el.addEventListener('click', handleBackdropClick);
    return () => el.removeEventListener('click', handleBackdropClick);
  }, [expanded]);
  const follow = useRef(true);
  const initial = useRef(true);
  const requestVersion = useRef(0);
  const inFlightReload = useRef(false);
  const pendingReload = useRef(false);
  const scrollPositions = useRef(new WeakMap<HTMLElement, number>());
  const historyAnchor = useRef<{
    el: HTMLDivElement;
    top: number;
    height: number;
  } | null>(null);
  const current = useRef(page);
  current.current = page;
  const endpoint = `/api/sessions/${session.id}/events`;

  const handleSend = (text: string) => {
    const optId = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const optEvent: DisplayEvent = {
      id: optId,
      role: 'user',
      text,
      timestamp: new Date().toISOString(),
    };
    setOptimisticEvents((prev) => [...prev, optEvent]);
    setIsGenerating(true);
    follow.current = true;
  };

  const handleSendError = (text: string) => {
    setOptimisticEvents((prev) => prev.filter((e) => e.text !== text));
    setIsGenerating(false);
  };

  const executionLabel: Record<Execution, string> = {
    RUNNING: t.states.RUNNING,
    WAITING_INPUT: t.states.WAITING_INPUT,
    WAITING_APPROVAL: t.states.WAITING_APPROVAL,
    COMPLETED: t.states.COMPLETED,
    FAILED: t.states.FAILED_BADGE,
    IDLE: t.states.IDLE,
    UNKNOWN: t.states.UNKNOWN,
  };
  const attentionLabel: Record<Attention, string> = {
    BASELINE_EXISTING: t.states.BASELINE_EXISTING_BADGE,
    READ: t.states.READ,
    UNREAD_OUTPUT: t.states.UNREAD_OUTPUT,
    UNREAD_COMPLETION: t.states.UNREAD_COMPLETION,
    ARCHIVED: t.states.ARCHIVED,
  };

  const scrollBottom = () => {
    const el = expanded ? modalScroll.current : scroll.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      scrollPositions.current.set(el, el.scrollTop);
    }
  };

  useLayoutEffect(() => {
    if (expanded && !dialog.current?.open) {
      dialog.current?.showModal();
      scrollBottom();
    } else if (!expanded) dialog.current?.close();
    const anchor = historyAnchor.current;
    if (anchor) {
      anchor.el.scrollTop = anchor.top + anchor.el.scrollHeight - anchor.height;
      scrollPositions.current.set(anchor.el, anchor.el.scrollTop);
      historyAnchor.current = null;
    } else if (follow.current) scrollBottom();
  });

  useLayoutEffect(() => {
    const el = expanded ? modalScroll.current : scroll.current;
    const body = expanded ? modalContent.current : content.current;
    const observer = new ResizeObserver(() => {
      if (follow.current) scrollBottom();
    });
    if (el) observer.observe(el);
    if (body) observer.observe(body);
    return () => observer.disconnect();
  }, [expanded]);

  async function reload(force = false) {
    if (inFlightReload.current && !force) {
      pendingReload.current = true;
      return;
    }
    inFlightReload.current = true;
    pendingReload.current = false;
    const startedAt = Date.now();
    if (force) setReloading(true);
    const version = ++requestVersion.current;
    try {
      const fetchFn = expanded || autoExpand || force ? request : readPage;
      const result = await fetchFn<EventPage>(endpoint);
      if (force) {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 240) {
          await new Promise((r) => setTimeout(r, 240 - elapsed));
        }
      }
      if (version !== requestVersion.current) return;
      if (force || initial.current || follow.current) {
        follow.current = true;
        setPage(result);
        setPending(undefined);
        initial.current = false;
      } else if (result.items.at(-1)?.id !== current.current?.items.at(-1)?.id) setPending(result);
      else
        setPage((previous) =>
          previous ? { ...previous, snapshotCursor: result.snapshotCursor } : result,
        );
      setError('');
    } catch (e) {
      if (force) {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 240) {
          await new Promise((r) => setTimeout(r, 240 - elapsed));
        }
      }
      if (version === requestVersion.current) {
        setError((e as Error).message);
        if (force) setErrorPulse((p) => p + 1);
      }
    } finally {
      if (force) setReloading(false);
      if (version === requestVersion.current) {
        inFlightReload.current = false;
        if (pendingReload.current) {
          pendingReload.current = false;
          void reload();
        }
      }
    }
  }

  useEffect(() => {
    return () => {
      requestVersion.current++;
      inFlightReload.current = false;
      pendingReload.current = false;
    };
  }, []);

  useEffect(() => {
    void reload();
  }, [session.revision]);

  useEffect(() => {
    if (!page?.items?.length) return;
    const hasUserInPage = page.items.some((i) => i.role === 'user');
    setOptimisticEvents((prev) => {
      if (prev.length === 0) return prev;
      let remaining = prev.filter((o) => !(hasUserInPage && o.id.startsWith('optimistic-init-')));
      for (const item of page.items) {
        if (item.role === 'user') {
          const itemText = item.text.trim();
          const idx = remaining.findIndex((o) => {
            const optText = o.text.trim();
            return optText === itemText || (optText.length > 0 && itemText.startsWith(optText));
          });
          if (idx !== -1) {
            remaining.splice(idx, 1);
          }
        }
      }
      return remaining;
    });
  }, [page?.items]);

  // Sync generating state when session.execution changes
  useEffect(() => {
    if (session.execution === 'RUNNING') {
      setIsGenerating(true);
      void reload();
    } else if (session.execution !== 'UNKNOWN') {
      if (optimisticEvents.length === 0) {
        setIsGenerating(false);
      }
      void reload();
    }
  }, [session.execution, optimisticEvents.length]);

  // When generating or running, periodically poll reload so tool calls and incoming events appear live
  useEffect(() => {
    if (!isGenerating && session.execution !== 'RUNNING') return;
    if (error) return;
    const tunnel = isTunnelHost();
    const pollMs = expanded ? (tunnel ? 2500 : 1200) : tunnel ? 5000 : 3000;
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reload();
    }, pollMs);
    return () => clearInterval(interval);
  }, [isGenerating, session.execution, expanded, error]);

  // Clean up any unmatched follow-up optimistic events only after generation is genuinely finished
  // and native user records have been loaded. Never wipe out initial prompt before native records arrive.
  useEffect(() => {
    if (
      isGenerating ||
      session.execution === 'RUNNING' ||
      session.execution === 'UNKNOWN' ||
      optimisticEvents.length === 0 ||
      !page?.items?.some((i) => i.role === 'user')
    ) {
      return;
    }
    const timer = setTimeout(() => {
      setOptimisticEvents([]);
    }, 3000);
    return () => clearTimeout(timer);
  }, [isGenerating, session.execution, optimisticEvents.length, page?.items]);

  useLayoutEffect(() => {
    if (optimisticEvents.length > 0 || isGenerating) {
      scrollBottom();
    }
  }, [optimisticEvents.length, isGenerating]);

  async function older() {
    if (!page?.nextCursor || busy) return;
    setBusy(true);
    follow.current = false;
    const el = expanded ? modalScroll.current : scroll.current;
    const height = el?.scrollHeight ?? 0;
    const top = el?.scrollTop ?? 0;
    try {
      const result = await readPage<EventPage>(
        endpoint + '?cursor=' + encodeURIComponent(page.nextCursor),
      );
      const seen = new Set(page.items.map((e) => e.id));
      const items = [...result.items.filter((e) => !seen.has(e.id)), ...page.items];
      if (new TextEncoder().encode(JSON.stringify(items)).length > 5 * 1024 * 1024)
        throw new Error(t.card.bufferLimitError);
      if (el) historyAnchor.current = { el, top, height };
      setPage({
        ...page,
        items,
        nextCursor: result.nextCursor,
        truncated: result.truncated,
      });
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function act(action: 'read' | 'archive' | 'unarchive') {
    if (!page && action !== 'unarchive') return;
    if (action === 'archive') {
      playSound('archive');
      setIsArchiving(true);
      await new Promise((resolve) => setTimeout(resolve, 240));
    } else if (action === 'read') {
      playSound('click');
    }
    setBusy(true);
    try {
      await request(`/api/sessions/${session.id}/${action}`, {
        cursor: page?.snapshotCursor,
      });
      await onChange(action);
      setError('');
    } catch (e) {
      setIsArchiving(false);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function latest() {
    follow.current = true;
    if (pending) {
      setPage(pending);
      setPending(undefined);
    } else void reload(true);
  }

  const projectDisplay = resolveProjectDisplay(session.cwd);

  const toggleExpand = (next: boolean) => {
    setExpanded(next);
    onExpandChange?.(next);
    if (typeof window !== 'undefined') {
      try {
        const u = new URL(window.location.href);
        if (next && window.matchMedia('(max-width: 768px)').matches) {
          if (u.searchParams.get('session') !== session.id) {
            u.searchParams.set('session', session.id);
            window.history.pushState({ agentBoardSession: session.id }, '', u.toString());
          }
        } else if (!next && u.searchParams.get('session') === session.id) {
          u.searchParams.delete('session');
          window.history.replaceState(null, '', u.toString());
        }
      } catch {}
    }
  };

  useEffect(() => {
    if (!expanded || typeof window === 'undefined') return;
    const handlePopState = () => {
      try {
        const currentSession = new URLSearchParams(window.location.search).get('session');
        if (currentSession !== session.id) {
          setExpanded(false);
          onExpandChange?.(false);
        }
      } catch {}
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [expanded, session.id, onExpandChange]);

  const renderHeader = (isModal = false) => (
    <header className={styles.cardHeader}>
      {isModal && (
        <button
          type="button"
          className={styles.mobileBackBtn}
          onClick={(e) => {
            e.stopPropagation();
            toggleExpand(false);
          }}
          aria-label={t.card.backToBoard}
        >
          {t.card.backToBoard}
        </button>
      )}
      <div className={styles.cardIdentity}>
        <span className={styles.provider} data-provider={session.provider}>
          <AgentLogo provider={session.provider} />
        </span>
        <div>
          <h3
            title={
              projectDisplay
                ? `${sessionTitle}\n📁 ${projectDisplay.name} (${projectDisplay.path})`
                : sessionTitle
            }
          >
            {sessionTitle}
          </h3>
          <p>
            <span className={styles.cardProviderId} title={session.nativeId}>
              {session.provider === 'codex'
                ? 'Codex'
                : session.provider === 'antigravity'
                  ? 'Antigravity'
                  : 'Claude'}{' '}
              <span>· {session.nativeId.slice(0, 8)}</span>
            </span>
            {projectDisplay && (
              <span
                className={styles.cardProjectBadge}
                title={`${projectDisplay.name}\n${projectDisplay.path}`}
              >
                <strong className={styles.cardProjectName}>📁 {projectDisplay.name}</strong>
                <span className={styles.cardProjectPath}>{projectDisplay.path}</span>
              </span>
            )}
          </p>
        </div>
      </div>
      <div className={styles.cardHeaderActions} onClick={(e) => e.stopPropagation()}>
        {onOpenRemote && (
          <button
            type="button"
            className={styles.iconButton}
            title={t.card.openOnPhone}
            aria-label={t.card.openOnPhone}
            onClick={() => {
              playSound('click');
              onOpenRemote(session);
            }}
          >
            📱
          </button>
        )}
        <button
          type="button"
          className={styles.iconButton}
          aria-label={expanded ? t.card.collapseSession : t.card.expandSession}
          onClick={() => toggleExpand(!expanded)}
        >
          {expanded ? '↙' : '↗'}
        </button>
      </div>
    </header>
  );

  const activity = session.execution === 'UNKNOWN' ? session.activity : undefined;
  const previewInfo = extractPreviewSnippet(page?.items, sessionReason);
  const freshness = getFreshnessInfo(session.updatedAt, session.execution, activity?.label);
  const badges = (
    <div className={styles.badges}>
      <span
        className={styles.execution}
        data-state={session.execution}
        data-activity={activity?.label}
        title={
          activity
            ? t.card.activityTooltip(
                sessionReason,
                new Date(activity.observedAt).toLocaleTimeString(locale),
              )
            : sessionReason
        }
      >
        <i />
        {activity
          ? (activity.label === '近期有输出' ? t.card.recentOutput : t.card.noRecentUpdate)
          : executionLabel[session.execution]}
      </span>
      <TaskAgeBadge
        updatedAt={session.updatedAt}
        execution={session.execution}
        activityLabel={activity?.label}
      />
      {newlyDiscovered && <span className={styles.attention}>{t.states.newDiscovered}</span>}
      <span className={styles.attention} data-state={session.attention}>
        {attentionLabel[session.attention]}
      </span>
    </div>
  );

  const providerName =
    session.provider === 'codex'
      ? 'Codex'
      : session.provider === 'antigravity'
        ? 'Antigravity'
        : 'Claude';

  const body = (isModal = false) => {
    const nativeItems = page?.items ?? [];
    const hasNativeUser = nativeItems.some((item) => item.role === 'user');
    const visibleOptimistic = optimisticEvents.filter((opt) => {
      if (hasNativeUser && opt.id.startsWith('optimistic-init-')) return false;
      const optText = opt.text.trim();
      return !nativeItems.some((item) => {
        if (item.role !== 'user') return false;
        const itemText = item.text.trim();
        return itemText === optText || (optText.length > 0 && itemText.startsWith(optText));
      });
    });
    const fallbackInitEvent: DisplayEvent[] =
      !hasNativeUser &&
      initialPrompt?.trim() &&
      !visibleOptimistic.some((opt) => opt.id.startsWith('optimistic-init-'))
        ? [
            {
              id: `optimistic-init-fallback-${session.id}`,
              role: 'user',
              text: initialPrompt.trim(),
              timestamp: initTimestampRef.current,
            },
          ]
        : [];
    const displayItems = [...nativeItems, ...fallbackInitEvent, ...visibleOptimistic];
    const lastItem = displayItems[displayItems.length - 1];
    const isLastEventAssistant = lastItem?.role === 'assistant';
    const showTyping = (isGenerating || session.execution === 'RUNNING') && !isLastEventAssistant;
    return (
      <div
        className={styles.scroll}
        ref={isModal ? modalScroll : scroll}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el !== (expanded ? modalScroll.current : scroll.current)) return;
          const previous = scrollPositions.current.get(el) ?? 0;
          const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 45;
          // A content/viewport resize may emit scroll without an upward user movement.
          if (!bottom && el.scrollTop < previous - 1) follow.current = false;
          else if (bottom && el.scrollTop > previous) follow.current = true;
          scrollPositions.current.set(el, el.scrollTop);
        }}
        tabIndex={0}
        aria-label={t.card.sessionContent(session.provider)}
      >
        <div ref={isModal ? modalContent : content}>
          {session.diagnostics.map((d) => (
            <p className={styles.recordNotice} key={d}>
              {tr(d)}
            </p>
          ))}
          {page?.nextCursor && (
            <button className={styles.historyButton} onClick={() => void older()} disabled={busy}>
              {t.card.loadEarlier}
            </button>
          )}
          {!page && !error && !displayItems.length && (
            <p className={styles.loading}>{t.card.readingNativeRecords}</p>
          )}
          {page && !displayItems.length && (
            <p className={styles.loading}>{t.card.noDisplayableRecords}</p>
          )}
          {displayItems.map((event, index) => {
            const isLast = index === displayItems.length - 1;
            const isPendingQuestionOnCard =
              !isModal &&
              isLast &&
              session.execution === 'WAITING_INPUT' &&
              event.role === 'tool';
            return (
              <div key={event.id}>
                {session.segments > 1 &&
                  event.segment !== displayItems[index - 1]?.segment &&
                  event.segment && (
                    <p className={styles.segment}>{t.card.nativeSegment(event.segment)}</p>
                  )}
                <EventContent
                  sessionId={session.id}
                  event={event}
                  defaultOpenTool={isPendingQuestionOnCard}
                  onQuickInteract={
                    isPendingQuestionOnCard
                      ? () => {
                          playSound('click');
                          toggleExpand(true);
                        }
                      : undefined
                  }
                />
              </div>
            );
          })}
          {showTyping && (
            <div
              className={`${styles.event} ${styles.typingEvent}`}
              data-role="assistant"
            >
              <div className={styles.eventLabel}>
                <span>{providerName}</span>
              </div>
              <div className={styles.typingIndicator}>
                <span className={styles.typingText}>
                  {t.card.generatingReply(providerName)}
                </span>
                <span className={styles.typingDots} aria-hidden="true">
                  <span className={styles.typingDot} />
                  <span className={styles.typingDot} />
                  <span className={styles.typingDot} />
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  const isStaleWorker =
    freshness.level === 'stale' &&
    (session.execution === 'RUNNING' || session.execution === 'UNKNOWN');

  const controls = (isModal = false) => (
    <>
      {(error || pending || (!isModal && isStaleWorker)) && (
        <div className={styles.inlineStatus}>
          {error ? (
            <span
              key={errorPulse}
              role="alert"
              className={`${styles.inlineErrorRow} ${errorPulse > 0 ? styles.errorShake : ''}`}
            >
              <span className={styles.inlineErrorText}>{tr(error)}</span>
              <button
                type="button"
                disabled={reloading}
                onClick={() => {
                  playSound('click');
                  void reload(true);
                }}
              >
                <span className={reloading ? styles.spinIcon : ''} aria-hidden="true">
                  ↻
                </span>
                <span>{reloading ? t.common.reloading : t.common.reload}</span>
              </button>
            </span>
          ) : pending ? (
            <button onClick={latest}>{t.card.viewLatestOutput}</button>
          ) : (
            <span role="status" className={styles.staleInlineStatus}>
              ⚠️ {t.card.staleNotice}{' '}
              <button
                type="button"
                disabled={reloading}
                onClick={() => {
                  playSound('click');
                  void reload(true);
                }}
              >
                <span className={reloading ? styles.spinIcon : ''} aria-hidden="true">
                  ↻
                </span>
                <span>{reloading ? t.common.reloading : t.common.reload}</span>
              </button>
            </span>
          )}
        </div>
      )}
      {!isModal && (
        <div className={styles.interactAction}>
          <button
            className={styles.fullInteractBtn}
            data-urgent={
              session.execution === 'WAITING_APPROVAL' ||
              session.execution === 'WAITING_INPUT'
            }
            data-running={session.execution === 'RUNNING'}
            onClick={() => {
              playSound('click');
              toggleExpand(true);
            }}
            aria-label={t.card.interact}
          >
            {session.execution === 'WAITING_APPROVAL' ||
            session.execution === 'WAITING_INPUT'
              ? '⚡ '
              : ''}
            {t.card.interact}
          </button>
        </div>
      )}
      <footer className={styles.cardFooter}>
        <button disabled={busy || !page} onClick={() => void act('read')}>
          {t.card.markAsRead}
        </button>
        <button
          disabled={busy || (!page && !session.archived)}
          title={session.archived ? t.card.restoreTooltip : t.card.archiveTooltip}
          onClick={() => void act(session.archived ? 'unarchive' : 'archive')}
        >
          {session.archived ? t.card.restoreToBoard : t.card.archive}
        </button>
      </footer>
    </>
  );

  return (
    <>
      <article
        className={styles.card}
        data-session-id={session.id}
        data-order={session.order}
        data-execution={session.execution}
        data-attention={session.attention}
        data-freshness={freshness.level}
        data-archiving={isArchiving}
        onClick={(e) => {
          if (typeof window === 'undefined') return;
          if (!window.matchMedia('(max-width: 768px)').matches) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest('button, a, input, select, textarea, [role="button"]')) return;
          playSound('click');
          toggleExpand(true);
        }}
      >
        {renderHeader(false)}
        <div className={styles.mobileSessionSummary}>
          <p className={styles.mobileSessionPreview}>
            {previewInfo.roleIcon && (
              <span className={styles.mobilePreviewRole}>{previewInfo.roleIcon}</span>
            )}
            <span>{previewInfo.text}</span>
          </p>
          <div className={styles.mobileSessionMetaRow}>
            <div className={styles.mobileSessionBadges}>
              <span
                className={styles.execution}
                data-state={session.execution}
                data-activity={activity?.label}
              >
                <i />
                {activity
                  ? activity.label === '近期有输出'
                    ? t.card.recentOutput
                    : t.card.noRecentUpdate
                  : executionLabel[session.execution]}
              </span>
              <TaskAgeBadge
                updatedAt={session.updatedAt}
                execution={session.execution}
                activityLabel={activity?.label}
                compact
              />
              {(session.attention === 'UNREAD_COMPLETION' ||
                session.attention === 'UNREAD_OUTPUT' ||
                newlyDiscovered) && (
                <span className={styles.attention} data-state={session.attention}>
                  {newlyDiscovered ? t.states.newDiscovered : attentionLabel[session.attention]}
                </span>
              )}
            </div>
            <span className={styles.mobileEnterHint}>
              <span className={styles.mobileChevron} aria-hidden="true">
                ›
              </span>
            </span>
          </div>
        </div>
        {badges}
        {body()}
        {controls()}
      </article>
      <dialog
        ref={dialog}
        closedby="any"
        className={styles.dialog}
        onCancel={(e) => {
          if (document.querySelector('.yarl__root')) {
            e.preventDefault();
            return;
          }
          toggleExpand(false);
        }}
        onClose={() => toggleExpand(false)}
        aria-label={t.card.sessionDetails(sessionTitle)}
      >
        {expanded && (
          <div className={styles.expandedCard}>
            {renderHeader(true)}
            {badges}
            {isStaleWorker && (
              <div className={styles.staleNoticeBanner} role="status">
                <span className={styles.staleWarningIcon}>⚠️</span>
                <span>{t.card.staleNotice}</span>
              </div>
            )}
            {body(true)}
            <InteractionPanel
              id={session.id}
              onComplete={() => {
                void reload(true);
                void onChange();
                setIsGenerating(false);
              }}
              onSend={handleSend}
              onSendError={handleSendError}
              onPhaseChange={(phase) => {
                if (phase === 'RUNNING') {
                  setIsGenerating(true);
                } else if (
                  phase === 'READY' ||
                  phase === 'COMPLETED' ||
                  phase === 'FAILED'
                ) {
                  setIsGenerating(false);
                  void reload(true);
                  void onChange();
                }
              }}
            />
            {controls(true)}
          </div>
        )}
      </dialog>
    </>
  );
}
