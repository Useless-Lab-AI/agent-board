import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { InteractionView } from '../shared/interaction.js';
import { isTunnelHost, request, subscribeServerEvents } from './api.js';
import { useI18n } from './i18n/index.js';
import { playSound } from './sound.js';
import { CopyButton } from './CopyButton.js';
import { ChatComposer, type AttachedFileItem } from './ChatComposer.js';
import { InteractiveQuestionCard } from './QuestionCard.js';
import styles from './Board.module.css';

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    try {
      return crypto.randomUUID();
    } catch {}
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

function SetupSnippet({ text }: { text: string }) {
  return (
    <div style={{ position: 'relative', margin: '4px 0' }}>
      <pre style={{ margin: 0, background: 'var(--c-eaf1ec)', padding: '6px 36px 6px 8px', borderRadius: 4, overflowX: 'auto', fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {text}
      </pre>
      <div style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }}>
        <CopyButton text={text} variant="tool" />
      </div>
    </div>
  );
}

function DiffDetailView({ detail }: { detail: string }) {
  const { t } = useI18n();
  const lines = detail.split('\n');
  const isDiff = lines.some(
    (l) => l.startsWith('+') || l.startsWith('-') || l.startsWith('@@'),
  );
  return (
    <div style={{ position: 'relative' }}>
      <div style={{ position: 'absolute', top: 6, right: 6, zIndex: 2 }}>
        <CopyButton text={detail} label={t.common.copy} variant="tool" />
      </div>
      {!isDiff ? (
        <pre className={styles.diffBox}>{detail}</pre>
      ) : (
        <div className={styles.diffBox}>
          {lines.map((line, idx) => {
            let lineClass = styles.diffLine;
            if (line.startsWith('+') && !line.startsWith('+++')) {
              lineClass = `${styles.diffLine} ${styles.diffAdd}`;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              lineClass = `${styles.diffLine} ${styles.diffRemove}`;
            } else if (
              line.startsWith('//') ||
              line.startsWith('#') ||
              line.startsWith('/*')
            ) {
              lineClass = `${styles.diffLine} ${styles.diffComment}`;
            }
            return (
              <span key={idx} className={lineClass}>
                {line || ' '}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function InteractionPanel({
  id,
  onComplete,
  onSend,
  onSendError,
  onPhaseChange,
}: {
  id: string;
  onComplete: () => void;
  onSend?: (text: string) => void;
  onSendError?: (text: string) => void;
  onPhaseChange?: (phase: InteractionView['phase']) => void;
}) {
  const { t, tr } = useI18n();
  const [view, setView] = useState<InteractionView>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [posting, setPosting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [attachments, setAttachments] = useState<AttachedFileItem[]>([]);
  const output = useRef<HTMLPreElement>(null),
    follow = useRef(true);
  const current = useRef(view);
  current.current = view;
  const callback = useRef(onComplete);
  callback.current = onComplete;
  const phaseCallback = useRef(onPhaseChange);
  phaseCallback.current = onPhaseChange;
  const serial = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const base = `/api/sessions/${id}/interaction`;

  const labels: Record<InteractionView['phase'], string> = {
    OBSERVE_ONLY: t.interaction.phases.OBSERVE_ONLY,
    READY: t.interaction.phases.READY,
    QUEUED: t.interaction.phases.QUEUED,
    STARTING: t.interaction.phases.STARTING,
    RUNNING: t.interaction.phases.RUNNING,
    WAITING_APPROVAL: t.interaction.phases.WAITING_APPROVAL,
    WAITING_INPUT: t.interaction.phases.WAITING_INPUT,
    COMPLETED: t.interaction.phases.COMPLETED,
    FAILED: t.interaction.phases.FAILED,
    INTERRUPTED: t.interaction.phases.INTERRUPTED,
  };

  function accept(result: InteractionView) {
    const before = current.current;
    if (
      before &&
      before.serviceEpoch === result.serviceEpoch &&
      before.revision > result.revision
    )
      return;
    if (before && before.serviceEpoch !== result.serviceEpoch) {
      setError(t.interaction.serviceRestarted);
    }
    if (!before || before.phase !== result.phase) {
      phaseCallback.current?.(result.phase);
    }
    if (
      before &&
      before.phase !== result.phase &&
      (['COMPLETED', 'FAILED', 'INTERRUPTED'].includes(result.phase) ||
        (before.phase === 'RUNNING' && result.phase === 'READY'))
    ) {
      callback.current();
    }
    current.current = result;
    setView(result);
  }

  useEffect(() => {
    let disposed = false,
      timer: ReturnType<typeof setTimeout> | undefined,
      refreshing = false;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      const call = ++serial.current;
      try {
        const v = await request<InteractionView>(base);
        if (!disposed && call === serial.current) {
          setError((prev) =>
            prev && prev !== t.interaction.serviceRestarted ? '' : prev,
          );
          accept(v);
        }
      } catch (e) {
        if (!disposed) setError((e as Error).message);
      } finally {
        refreshing = false;
      }
    }
    refreshRef.current = refresh;
    const unsubscribe = subscribeServerEvents({
      onOpen: () => {
        if (disposed) return;
        setConnected(true);
        void refresh();
      },
      onError: () => {
        if (!disposed) setConnected(false);
      },
      events: {
        interaction: (event) => {
          try {
            if (JSON.parse(event.data).id === id && !timer) {
              timer = setTimeout(() => {
                timer = undefined;
                void refresh();
              }, 100);
            }
          } catch {}
        },
      },
    });
    void refresh();
    const pollInterval = isTunnelHost() ? 4000 : 3000;
    const poll = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refresh();
    }, pollInterval);
    return () => {
      disposed = true;
      serial.current++;
      unsubscribe();
      clearInterval(poll);
      if (timer) clearTimeout(timer);
    };
  }, [base, id]);

  useLayoutEffect(() => {
    if (follow.current && output.current)
      output.current.scrollTop = output.current.scrollHeight;
  }, [view?.output]);

  const busy =
    !!view &&
    ['STARTING', 'RUNNING', 'WAITING_APPROVAL', 'WAITING_INPUT'].includes(
      view.phase,
    );

  async function post(action: string, body: Record<string, unknown>) {
    if (!view || posting) return;
    setPosting(true);
    setError('');
    serial.current++;
    try {
      const result = await request<InteractionView>(`${base}/${action}`, {
        serviceEpoch: view.serviceEpoch,
        runtimeEpoch: view.runtimeEpoch,
        ...body,
      });
      accept(result);
      if (action === 'send') {
        follow.current = true;
      }
    } catch (e) {
      setError(
        `${(e as Error).message}${action === 'send' ? t.interaction.sendErrorSuffix : ''}`,
      );
      if (action === 'send' && typeof body.text === 'string') {
        setDraft((cur) => (cur ? cur : (body.text as string)));
        onSendError?.(body.text);
      }
      void refreshRef.current();
    } finally {
      setPosting(false);
    }
  }

  const isOnline = connected || !!view?.connected;
  const isUploading = attachments.some((a) => a.uploading);
  const canSend =
    !!view &&
    view.canSend &&
    !posting &&
    !isUploading &&
    isOnline &&
    (!!draft.trim() || attachments.some((a) => !a.uploading && !a.error && a.localPath));

  return (
    <section className={styles.interaction} aria-label={t.interaction.heading}>
      <div className={styles.interactionHeading}>
        <strong>{view ? labels[view.phase] : t.interaction.checkingCapability}</strong>
        <span>{connected ? t.interaction.keepOriginalOpen : t.interaction.reconnecting}</span>
      </div>
      <p className={styles.interactionHint}>{tr(view?.reason)}</p>
      {view?.setup && !view.connected && (
        <details className={styles.runtimeOutput}>
          <summary>{t.interaction.claudeSetupTitle}</summary>
          <p style={{ margin: '8px 0 4px', color: 'var(--c-6d7f73)' }}>{t.interaction.claudeSetupReadonlyNotice}</p>
          <p style={{ margin: '4px 0 8px', fontWeight: 600 }}>{t.interaction.claudeSetupNotice}</p>

          <div style={{ margin: '10px 0', padding: '10px 12px', borderRadius: 8, background: 'var(--c-f4f7f5)', border: '1px solid var(--c-dce5df)' }}>
            <strong style={{ color: 'var(--c-274b35)' }}>{t.interaction.claudeSetupMethod1Title}</strong>
            <p style={{ margin: '6px 0 2px' }}>{t.interaction.claudeSetupMethod1Step1}</p>
            <SetupSnippet text={view.setup.quickstart || 'npm run setup'} />
            <p style={{ margin: '6px 0 2px' }}>{t.interaction.claudeSetupMethod1Step2}</p>
            <SetupSnippet text={view.setup.recommendedCommand || 'claude-board'} />
          </div>

          <details style={{ margin: '8px 0' }}>
            <summary style={{ cursor: 'pointer', color: 'var(--c-52685a)', fontWeight: 500 }}>{t.interaction.claudeSetupMethod2Title}</summary>
            <p style={{ margin: '6px 0 2px' }}>{t.interaction.claudeSetupStep1}</p>
            <SetupSnippet text={view.setup.config} />
            <p style={{ margin: '6px 0 2px' }}>{t.interaction.claudeSetupStep2}</p>
            <SetupSnippet text={view.setup.command} />
          </details>

          <p style={{ margin: '10px 0 4px', fontSize: '11px', color: 'var(--c-77857d)' }}>{t.interaction.claudeSetupStep3}</p>
        </details>
      )}
      {view?.output && (
        <details
          open={busy}
          key={busy ? 'active' : 'finished'}
          className={styles.runtimeOutput}
        >
          <summary style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              {t.interaction.channelReply}
              {view.truncated ? t.interaction.earlierTruncated : ''}
            </span>
            <CopyButton text={view.output} label={t.common.copy} variant="tool" />
          </summary>
          <pre
            ref={output}
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {view.output}
          </pre>
        </details>
      )}
      <div className={styles.requests}>
        {view?.pending.map((p) =>
          p.kind === 'question' ? (
            <InteractiveQuestionCard
              key={p.id}
              request={p}
              disabled={posting || !isOnline}
              onSubmit={(payload) =>
                void post('decision', payload as unknown as Record<string, unknown>)
              }
            />
          ) : (
            <div key={p.id} className={styles.permission}>
              <div className={styles.permissionHeader}>
                <span>⚡ {tr(p.title)}</span>
              </div>
              {p.detail && <DiffDetailView detail={p.detail} />}
              <div className={styles.interactionActions}>
                <button
                  className={styles.denyButton}
                  disabled={posting || !isOnline}
                  onClick={() => {
                    playSound('click');
                    void post('decision', {
                      providerRequestId: p.id,
                      decision: 'deny',
                    });
                  }}
                >
                  {t.interaction.deny}
                </button>
                <button
                  className={styles.allowButton}
                  disabled={posting || !isOnline}
                  onClick={() => {
                    playSound('approve');
                    void post('decision', {
                      providerRequestId: p.id,
                      decision: 'allow',
                    });
                  }}
                >
                  ✓ {t.interaction.allow}
                </button>
              </div>
            </div>
          ),
        )}
      </div>
      {error && (
        <p role="alert" className={styles.interactionError}>
          <span>{tr(error)}</span>
          <button
            type="button"
            className={styles.interactionRetryBtn}
            disabled={retrying}
            onClick={async () => {
              playSound('click');
              setRetrying(true);
              const started = Date.now();
              try {
                await refreshRef.current();
                const elapsed = Date.now() - started;
                if (elapsed < 220) {
                  await new Promise((r) => setTimeout(r, 220 - elapsed));
                }
              } finally {
                setRetrying(false);
              }
            }}
          >
            <span className={retrying ? styles.spinIcon : ''} aria-hidden="true">
              ↻
            </span>
            <span>{retrying ? t.common.retrying : t.common.retry}</span>
          </button>
        </p>
      )}
      {view?.available &&
        view.phase !== 'OBSERVE_ONLY' &&
        !view.pending.some((p) => p.kind === 'question') &&
        (() => {
        const submitSend = () => {
          if (!canSend) return;
          const textToSend = draft;
          const readyAttachments = attachments
            .filter((a) => !a.uploading && !a.error && a.localPath)
            .map((a) => ({
              id: a.id,
              name: a.name,
              size: a.size,
              mimeType: a.mimeType,
              localPath: a.localPath!,
              url: a.url!,
            }));
          const sendPayload: Record<string, unknown> = {
            text: textToSend,
            requestId: generateRequestId(),
          };
          if (readyAttachments.length > 0) {
            sendPayload.attachments = readyAttachments;
          }
          setDraft('');
          setAttachments([]);
          onSend?.(textToSend);
          void post('send', sendPayload);
        };
        return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitSend();
            }}
          >
            <ChatComposer
              sessionId={id}
              value={draft}
              onChange={(val) => {
                setDraft(val);
                if (error) setError('');
              }}
              attachments={attachments}
              onAttachmentsChange={setAttachments}
              onSubmit={submitSend}
              placeholder={
                busy
                  ? t.interaction.composerBusyPlaceholder
                  : t.interaction.composerPlaceholder
              }
              ariaLabel={t.interaction.composerAria}
              label={t.interaction.composerLabel}
              onError={setError}
            />

            <div className={styles.interactionActions}>
              <small>{t.interaction.composerHint}</small>
              {view.canInterrupt && (
                <button
                  type="button"
                  disabled={posting || !isOnline}
                  onClick={() => void post('interrupt', {})}
                >
                  {t.interaction.stop}
                </button>
              )}
              <button disabled={!canSend}>
                {posting
                  ? t.interaction.sending
                  : isUploading
                    ? t.interaction.uploading
                    : busy
                      ? labels[view.phase] || t.interaction.phases.RUNNING
                      : t.interaction.send}
              </button>
            </div>
          </form>
        );
      })()}
      {view?.available && view.phase === 'OBSERVE_ONLY' && (
        <div className={styles.runtimeOutput}>
          <p style={{ margin: '8px 0', color: 'var(--c-66776c)', fontSize: '12px' }}>
            {tr(view.reason) || t.interaction.observeOnlyHint}
          </p>
        </div>
      )}
    </section>
  );
}
