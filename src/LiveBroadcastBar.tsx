import { useEffect, useRef, useState } from 'react';
import type {
  BroadcastChannelChoice,
  BroadcastState,
  Provider,
} from '../shared/types.js';
import { AgentLogo } from './AgentLogo.js';
import { useI18n } from './i18n/index.js';
import { playSound } from './sound.js';
import styles from './Board.module.css';

interface LiveBroadcastBarProps {
  state: BroadcastState | null;
  hasPendingReorder: boolean;
  refreshing: boolean;
  onReorderClick: () => void;
  onSelectSession: (sessionId: string) => void;
  onUpdateSettings: (patch: {
    enabled?: boolean;
    channelPreference?: BroadcastChannelChoice;
    refresh?: boolean;
  }) => Promise<void>;
}

function providerDisplayName(p: Provider): string {
  if (p === 'antigravity') return 'Antigravity';
  if (p === 'codex') return 'Codex';
  return 'Claude';
}

export function LiveBroadcastBar({
  state,
  hasPendingReorder,
  refreshing,
  onReorderClick,
  onSelectSession,
  onUpdateSettings,
}: LiveBroadcastBarProps) {
  const { t, tr } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  const enabled = state?.enabled ?? true;
  const mode = state?.mode ?? 'idle';
  const items = state?.items ?? [];
  const generating = Boolean(state?.generating);
  const activeChannel = state?.activeChannel ?? null;
  const activeModel = state?.activeModel ?? null;
  const channelPref = state?.channelPreference ?? 'auto';
  const channels = state?.availableChannels ?? [
    { provider: 'antigravity' as const, available: false, model: null },
    { provider: 'codex' as const, available: false, model: null },
    { provider: 'claude' as const, available: false, model: null },
  ];

  const hasWaitingItem = items.some(
    (item) => item.execution === 'WAITING_APPROVAL' || item.execution === 'WAITING_INPUT',
  );

  const tone: 'waiting' | 'active' | 'recent' | 'paused' | 'idle' = !enabled
    ? 'paused'
    : hasWaitingItem
      ? 'waiting'
      : mode === 'active'
        ? 'active'
        : mode === 'recent_completed'
          ? 'recent'
          : 'idle';

  const statusTag = !enabled
    ? t.broadcast.pausedTag
    : hasWaitingItem
      ? t.broadcast.waitingTag
      : mode === 'active'
        ? t.broadcast.liveTag
        : mode === 'recent_completed'
          ? t.broadcast.recentTag
          : null;

  const headlineText = !enabled
    ? t.broadcast.pausedText
    : state?.headline?.trim()
      ? state.headline.trim()
      : generating
        ? t.broadcast.generatingHint
        : t.broadcast.standbyText;

  const badgeLabel = !enabled
    ? t.broadcast.pausedTag
    : activeModel
      ? activeModel
      : t.broadcast.localFallbackLabel;

  const primaryItem = items[0] ?? null;

  const fullTooltip = (() => {
    if (!enabled) return t.broadcast.pausedText;
    const lines: string[] = [];
    if (state?.headline?.trim()) {
      lines.push(state.headline.trim());
    }
    for (const item of items) {
      const prefix = item.projectName ? `[${item.projectName}] ` : '';
      lines.push(`• ${prefix}${tr(item.sessionTitle)}：${item.summary}`);
    }
    return lines.join('\n') || headlineText;
  })();

  const handleSelectPref = async (pref: BroadcastChannelChoice) => {
    playSound('click');
    setUpdating(true);
    try {
      await onUpdateSettings({ channelPreference: pref, enabled: true });
      setMenuOpen(false);
    } finally {
      setUpdating(false);
    }
  };

  const handleManualRefresh = async () => {
    playSound('click');
    setUpdating(true);
    try {
      await onUpdateSettings({ refresh: true, enabled: true });
      setMenuOpen(false);
    } finally {
      setUpdating(false);
    }
  };

  const handleToggleEnabled = async () => {
    playSound('click');
    setUpdating(true);
    try {
      await onUpdateSettings({ enabled: !enabled });
      setMenuOpen(false);
    } finally {
      setUpdating(false);
    }
  };

  return (
    <section
      className={styles.broadcastBar}
      data-tone={tone}
      aria-label={t.broadcast.ariaLabel}
    >
      <div className={styles.broadcastChannelWrap} ref={menuWrapRef}>
        <button
          type="button"
          className={styles.broadcastChannelBtn}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          title={`${t.broadcast.channelMenuTitle} · ${badgeLabel}`}
          onClick={() => {
            playSound('click');
            setMenuOpen((v) => !v);
          }}
        >
          <span className={styles.broadcastDot} data-tone={tone} aria-hidden="true" />
          {enabled && activeChannel ? (
            <span className={styles.broadcastLogo} aria-hidden="true">
              <AgentLogo provider={activeChannel} size={13} />
            </span>
          ) : (
            <span className={styles.broadcastFallbackIcon} aria-hidden="true">
              📡
            </span>
          )}
          <span className={styles.broadcastModelName}>{badgeLabel}</span>
          {(generating || updating) && (
            <span
              className={`${styles.broadcastGeneratingIcon} ${styles.spinIcon}`}
              title={t.broadcast.generatingHint}
              aria-hidden="true"
            >
              ↻
            </span>
          )}
          <span className={styles.broadcastCaret} aria-hidden="true">
            ▾
          </span>
        </button>

        {menuOpen && (
          <div className={styles.broadcastMenu} role="menu" aria-label={t.broadcast.channelMenuTitle}>
            <div className={styles.broadcastMenuHeader}>{t.broadcast.channelMenuTitle}</div>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={channelPref === 'auto'}
              className={`${styles.broadcastMenuItem} ${
                channelPref === 'auto' ? styles.broadcastMenuItemActive : ''
              }`}
              disabled={updating}
              onClick={() => void handleSelectPref('auto')}
            >
              <div className={styles.broadcastMenuRowMain}>
                <span className={styles.broadcastMenuCheck}>
                  {channelPref === 'auto' ? '●' : '○'}
                </span>
                <div>
                  <div className={styles.broadcastMenuLabel}>{t.broadcast.channelAuto}</div>
                  <div className={styles.broadcastMenuDesc}>{t.broadcast.channelAutoDesc}</div>
                </div>
              </div>
            </button>

            {channels.map((ch) => {
              const isSelected = channelPref === ch.provider;
              return (
                <button
                  key={ch.provider}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  className={`${styles.broadcastMenuItem} ${
                    isSelected ? styles.broadcastMenuItemActive : ''
                  }`}
                  disabled={updating || !ch.available}
                  onClick={() => void handleSelectPref(ch.provider)}
                >
                  <div className={styles.broadcastMenuRowMain}>
                    <span className={styles.broadcastMenuCheck}>{isSelected ? '●' : '○'}</span>
                    <AgentLogo provider={ch.provider} size={14} />
                    <div>
                      <div className={styles.broadcastMenuLabel}>
                        {providerDisplayName(ch.provider)}
                      </div>
                      <div className={styles.broadcastMenuDesc}>
                        {ch.available && ch.model ? ch.model : t.broadcast.channelUnavailable}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}

            <div className={styles.broadcastMenuDivider} />
            <div className={styles.broadcastMenuActions}>
              <button
                type="button"
                className={styles.broadcastMenuActionBtn}
                disabled={updating}
                onClick={() => void handleManualRefresh()}
              >
                <span className={updating || generating ? styles.spinIcon : ''} aria-hidden="true">
                  ↻
                </span>
                <span>{t.broadcast.refreshNow}</span>
              </button>
              <button
                type="button"
                className={styles.broadcastMenuActionBtn}
                disabled={updating}
                onClick={() => void handleToggleEnabled()}
              >
                <span aria-hidden="true">{enabled ? '⏸' : '▶'}</span>
                <span>{enabled ? t.broadcast.pauseBtn : t.broadcast.resumeBtn}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <div
        className={styles.broadcastContent}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {statusTag && (
          <span className={styles.broadcastModeTag} data-tone={tone}>
            {statusTag}
          </span>
        )}

        {enabled && primaryItem ? (
          <button
            type="button"
            className={styles.broadcastHeadlineBtn}
            title={fullTooltip}
            onClick={() => {
              playSound('click');
              onSelectSession(primaryItem.sessionId);
            }}
          >
            <span className={styles.broadcastHeadlineText}>{headlineText}</span>
          </button>
        ) : (
          <span className={styles.broadcastHeadlineStatic} title={fullTooltip}>
            {headlineText}
          </span>
        )}

        {enabled && items.length > 1 && (
          <div className={styles.broadcastJumpList}>
            {items.slice(0, 3).map((item) => {
              const shortLabel = item.projectName || tr(item.sessionTitle);
              const isItemWaiting =
                item.execution === 'WAITING_APPROVAL' || item.execution === 'WAITING_INPUT';
              return (
                <button
                  key={item.sessionId}
                  type="button"
                  className={`${styles.broadcastJumpChip} ${
                    isItemWaiting ? styles.broadcastJumpChipWaiting : ''
                  }`}
                  title={`${t.broadcast.jumpToSession(tr(item.sessionTitle))}\n${item.summary}`}
                  onClick={() => {
                    playSound('click');
                    onSelectSession(item.sessionId);
                  }}
                >
                  <AgentLogo provider={item.provider} size={11} />
                  <span>{shortLabel}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {hasPendingReorder && (
        <button
          type="button"
          className={styles.broadcastReorderPill}
          disabled={refreshing}
          onClick={onReorderClick}
        >
          <span className={styles.pendingDot} />
          <span>{t.toolbar.reorderNotice}</span>
        </button>
      )}
    </section>
  );
}
