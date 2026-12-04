'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { renderSlideHtml } from '@/lib/renderer/slide-html';
import type { DeckAssetLibrary, DesignSystem, SlideSpec } from '@/lib/schema/slide-spec';

interface SlideCanvasPreviewProps {
  slide: SlideSpec;
  designSystem: DesignSystem;
  slideIndex: number;
  totalSlides: number;
  deckTitle?: string;
  assets?: DeckAssetLibrary;
  interactive?: boolean;
  onInlineEdit?: (path: string, value: string) => void;
  onEditTrigger?: (trigger: 'chart' | 'table') => void;
  className?: string;
}

export function SlideCanvasPreview({
  slide,
  designSystem,
  slideIndex,
  totalSlides,
  deckTitle,
  assets,
  interactive = false,
  onInlineEdit,
  onEditTrigger,
  className = '',
}: SlideCanvasPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [scale, setScale] = useState(0.5);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateScale = () => {
      const w = el.clientWidth;
      if (w > 0) {
        setScale(w / 1280);
      }
    };

    updateScale();
    const observer = new ResizeObserver(updateScale);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!interactive || (!onInlineEdit && !onEditTrigger)) return;
    const handler = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (win && event.source !== win) return;
      const data = event.data as {
        type?: string;
        path?: string;
        value?: string;
        trigger?: string;
      } | null;
      if (data?.type === 'SLIDECRAFT_INLINE_EDIT' && data.path && onInlineEdit) {
        onInlineEdit(data.path, String(data.value ?? ''));
      } else if (
        data?.type === 'SLIDECRAFT_EDIT_TRIGGER' &&
        (data.trigger === 'chart' || data.trigger === 'table') &&
        onEditTrigger
      ) {
        onEditTrigger(data.trigger);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [interactive, onInlineEdit, onEditTrigger]);

  const html = useMemo(
    () =>
      renderSlideHtml(slide, designSystem, slideIndex, totalSlides, {
        interactive,
        deckTitle,
        assets,
      }),
    [slide, designSystem, slideIndex, totalSlides, interactive, deckTitle, assets],
  );

  return (
    <div
      ref={containerRef}
      className={`relative aspect-[16/9] w-full overflow-hidden ${interactive ? '' : 'select-none'} ${className}`}
      style={{ backgroundColor: designSystem.palette.bg }}
    >
      <iframe
        ref={iframeRef}
        title={`slide-${slideIndex + 1}`}
        srcDoc={html}
        sandbox={interactive ? 'allow-same-origin allow-scripts' : 'allow-same-origin'}
        tabIndex={interactive ? 0 : -1}
        style={{
          width: '1280px',
          height: '720px',
          border: 0,
          position: 'absolute',
          top: 0,
          left: 0,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
          pointerEvents: interactive ? 'auto' : 'none',
          display: 'block',
        }}
      />
    </div>
  );
}
