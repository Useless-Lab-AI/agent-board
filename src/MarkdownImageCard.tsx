import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import Lightbox, { type ZoomRef } from 'yet-another-react-lightbox';
import Zoom from 'yet-another-react-lightbox/plugins/zoom';
import Fullscreen from 'yet-another-react-lightbox/plugins/fullscreen';
import Download from 'yet-another-react-lightbox/plugins/download';
import Captions from 'yet-another-react-lightbox/plugins/captions';
import Counter from 'yet-another-react-lightbox/plugins/counter';
import Thumbnails from 'yet-another-react-lightbox/plugins/thumbnails';
import 'yet-another-react-lightbox/styles.css';
import 'yet-another-react-lightbox/plugins/captions.css';
import 'yet-another-react-lightbox/plugins/counter.css';
import 'yet-another-react-lightbox/plugins/thumbnails.css';
import { withRemoteAuthUrl } from './api.js';
import styles from './Board.module.css';

const IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;

export interface LightboxSlideItem {
  src: string;
  alt: string;
  title: string;
  download?: { url: string; filename: string };
}

function getFileBaseName(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^data:image\//i.test(trimmed)) {
    const mimeMatch = trimmed.match(/^data:image\/([a-zA-Z0-9+.-]+)/i);
    const ext = mimeMatch ? mimeMatch[1].toLowerCase().replace('jpeg', 'jpg') : 'png';
    return `截图.${ext}`;
  }
  const clean = trimmed.replace(/[?#].*$/, '').replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || 'image.png';
}

export function isMarkdownImageLink(rawHref: string | undefined): boolean {
  if (!rawHref || typeof rawHref !== 'string') return false;
  const trimmed = rawHref.trim().replace(/^<|>$/g, '');
  if (!trimmed) return false;
  if (/^data:image\//i.test(trimmed)) return true;
  const withoutQuery = trimmed.replace(/[?#].*$/, '');
  return IMAGE_EXT_REGEX.test(withoutQuery);
}

export function resolveMarkdownImageUrl(
  rawSrc: string | undefined,
  sessionId: string,
): string {
  if (!rawSrc || typeof rawSrc !== 'string') return '';
  const cleaned = rawSrc.trim().replace(/^<|>$/g, '');
  if (!cleaned) return '';
  if (/^(https?:|data:image\/|blob:)/i.test(cleaned)) {
    return cleaned;
  }
  if (cleaned.startsWith('/api/')) {
    return withRemoteAuthUrl(cleaned);
  }
  return withRemoteAuthUrl(
    `/api/sessions/${encodeURIComponent(sessionId)}/image?path=${encodeURIComponent(cleaned)}`,
  );
}

export function normalizeMarkdownImages(text: string): string {
  if (!text) return '';
  const segments = text.split(/(```[\s\S]*?```)/g);
  return segments
    .map((segment, idx) => {
      if (idx % 2 === 1) return segment;
      return segment
        .replace(/\[图片:\s*([^\]]+)\]/g, (_match, rawUri: string) => {
          const uri = rawUri.trim();
          if (!uri || (!isMarkdownImageLink(uri) && !/^[A-Za-z]:[\/\\]|^\//.test(uri))) {
            return _match;
          }
          const normalized = uri.replace(/\\/g, '/');
          const name = getFileBaseName(normalized);
          return `![${name}](${normalized})`;
        })
        .replace(/\[Image:\s*([^\]]+)\]/g, (_match, rawUri: string) => {
          const uri = rawUri.trim();
          if (!uri || !isMarkdownImageLink(uri)) return _match;
          const normalized = uri.replace(/\\/g, '/');
          const name = getFileBaseName(normalized);
          return `![${name}](${normalized})`;
        });
    })
    .join('');
}

export function extractMarkdownImageSlides(
  markdownText: string,
  sessionId: string,
): LightboxSlideItem[] {
  if (!markdownText) return [];
  const withoutCode = markdownText.replace(/```[\s\S]*?```/g, '');
  const slides: LightboxSlideItem[] = [];
  const seen = new Set<string>();

  const addSlide = (rawLabel: string, rawTarget: string, requireImageExt: boolean) => {
    const target = rawTarget.trim().replace(/^<|>$/g, '');
    if (!target) return;
    if (requireImageExt && !isMarkdownImageLink(target)) return;
    const src = resolveMarkdownImageUrl(target, sessionId);
    if (!src || seen.has(src)) return;
    seen.add(src);
    const filename = getFileBaseName(target);
    const label = rawLabel.trim() || filename;
    slides.push({
      src,
      alt: label,
      title: label,
      download: {
        url: src,
        filename,
      },
    });
  };

  const tokenRegex = /(!?)\[([^\]]*)\]\(([^)\r\n]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(withoutCode)) !== null) {
    const isBang = match[1] === '!';
    const label = match[2] ?? '';
    const rawTarget = (match[3] ?? '').trim().replace(/\s+"[^"]*"$/, '');
    addSlide(label, rawTarget, !isBang);
  }

  return slides;
}

export function MarkdownImageCard({
  src,
  alt,
  fallbackText,
  onPreview,
}: {
  src: string;
  alt?: string;
  fallbackText: string;
  onPreview: (src: string, alt: string | undefined, event: MouseEvent<HTMLElement>) => void;
}) {
  const [failed, setFailed] = useState(false);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);

  if (!src || failed) {
    return <span className={styles.recordNotice}>{fallbackText}</span>;
  }

  const displayTitle = alt?.trim() || '图片预览';

  return (
    <span
      role="button"
      tabIndex={0}
      className={styles.mdImageCard}
      title={`${displayTitle}${dimensions ? ` (${dimensions.w}×${dimensions.h})` : ''} · 点击查看原图`}
      onClick={(e) => {
        e.stopPropagation();
        onPreview(src, displayTitle, e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onPreview(src, displayTitle, e as unknown as MouseEvent<HTMLElement>);
        }
      }}
    >
      <span className={styles.mdImageViewport}>
        <img
          src={src}
          alt={displayTitle}
          loading="lazy"
          className={styles.mdImageThumb}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setDimensions({ w: img.naturalWidth, h: img.naturalHeight });
            }
          }}
          onError={() => setFailed(true)}
        />
        <span className={styles.mdImageHoverBadge} aria-hidden="true">
          🔍 原图预览
        </span>
      </span>
      <span className={styles.mdImageFooter}>
        <span className={styles.mdImageCaption}>🖼️ {displayTitle}</span>
        {dimensions && (
          <span className={styles.mdImageResolution}>
            {dimensions.w}×{dimensions.h}
          </span>
        )}
      </span>
    </span>
  );
}

export function MarkdownImageChipLink({
  src,
  label,
  children,
  onPreview,
}: {
  src: string;
  label: string;
  children: ReactNode;
  onPreview: (src: string, alt: string | undefined, event: MouseEvent<HTMLElement>) => void;
}) {
  return (
    <button
      type="button"
      className={styles.mdImageChipLink}
      title={`${label} · 点击查看原图`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onPreview(src, label, e);
      }}
    >
      <span aria-hidden="true">🖼️</span>
      <span>{children}</span>
    </button>
  );
}

export function MarkdownImageLightbox({
  open,
  index,
  slides,
  portalRoot,
  onClose,
}: {
  open: boolean;
  index: number;
  slides: LightboxSlideItem[];
  portalRoot: HTMLElement | null;
  onClose: () => void;
}) {
  const zoomRef = useRef<ZoomRef>(null);
  const [zoomLevel, setZoomLevel] = useState(1);

  if (!open || slides.length === 0) return null;

  const hasMultiple = slides.length > 1;
  const plugins = hasMultiple
    ? [Zoom, Fullscreen, Download, Captions, Counter, Thumbnails]
    : [Zoom, Fullscreen, Download, Captions];

  const fitButton = (
    <button
      key="fit-screen"
      type="button"
      className="yarl__button"
      title="适配屏幕 (重置缩放 100%)"
      aria-label="适配屏幕"
      onClick={(e) => {
        e.stopPropagation();
        zoomRef.current?.changeZoom(1);
      }}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        fontSize: '12px',
        fontWeight: 600,
        padding: '6px 10px',
        color: '#fff',
      }}
    >
      <span>适配屏幕</span>
      <span style={{ opacity: 0.8, fontVariantNumeric: 'tabular-nums' }}>
        {Math.round(zoomLevel * 100)}%
      </span>
    </button>
  );

  return (
    <Lightbox
      open={open}
      close={onClose}
      index={index}
      slides={slides}
      plugins={plugins}
      portal={{
        root: portalRoot ?? (typeof document !== 'undefined' ? document.body : null),
      }}
      carousel={{
        finite: !hasMultiple,
        imageFit: 'contain',
      }}
      controller={{
        closeOnBackdropClick: true,
      }}
      zoom={{
        ref: zoomRef,
        maxZoomPixelRatio: 8,
        zoomInMultiplier: 1.5,
        doubleClickMaxStops: 3,
        scrollToZoom: true,
      }}
      on={{
        zoom: ({ zoom }) => setZoomLevel(zoom),
        view: () => setZoomLevel(1),
      }}
      toolbar={{
        buttons: [fitButton, 'zoom', 'fullscreen', 'download', 'close'],
      }}
      render={{
        buttonPrev: hasMultiple ? undefined : () => null,
        buttonNext: hasMultiple ? undefined : () => null,
      }}
      styles={{
        root: {
          zIndex: 2147483640,
        },
        container: {
          backgroundColor: 'rgba(10, 14, 12, 0.92)',
          backdropFilter: 'blur(6px)',
        },
      }}
    />
  );
}
