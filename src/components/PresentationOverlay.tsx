'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { SlideCanvasPreview } from '@/components/SlideCanvasPreview';
import type { DeckAssetLibrary, DesignSystem, SlideSpec } from '@/lib/schema/slide-spec';

interface PresentationOverlayProps {
  slides: SlideSpec[];
  initialIndex: number;
  designSystem: DesignSystem;
  deckTitle: string;
  assets?: DeckAssetLibrary;
  onClose: () => void;
}

export function PresentationOverlay({
  slides,
  initialIndex,
  designSystem,
  deckTitle,
  assets,
  onClose,
}: PresentationOverlayProps) {
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(initialIndex, Math.max(0, slides.length - 1))),
  );
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));
  const wasFullscreenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const goPrev = useCallback(() => {
    setIndex((i) => Math.max(0, i - 1));
  }, []);

  const goNext = useCallback(() => {
    setIndex((i) => Math.min(Math.max(0, slides.length - 1), i + 1));
  }, [slides.length]);

  useEffect(() => {
    const onResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    let disposed = false;
    const el = document.documentElement;
    if (el.requestFullscreen) {
      el.requestFullscreen()
        .then(() => {
          if (!disposed) wasFullscreenRef.current = true;
        })
        .catch(() => {
          wasFullscreenRef.current = false;
        });
    }

    const onFullscreenChange = () => {
      if (disposed) return;
      if (document.fullscreenElement) {
        wasFullscreenRef.current = true;
      } else if (wasFullscreenRef.current) {
        wasFullscreenRef.current = false;
        onCloseRef.current();
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      disposed = true;
      wasFullscreenRef.current = false;
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      } else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault();
        goNext();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        goPrev();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goNext, goPrev]);

  const currentSlide = slides[index] || slides[0];
  const scale = Math.max(0.2, Math.min(viewport.w / 1280, viewport.h / 720));
  const stageW = Math.floor(1280 * scale);
  const stageH = Math.floor(720 * scale);

  if (!currentSlide) return null;

  return (
    <div
      data-testid="presentation-overlay"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) goNext();
      }}
    >
      <div
        className="relative overflow-hidden shadow-2xl"
        style={{ width: `${stageW}px`, height: `${stageH}px` }}
      >
        <SlideCanvasPreview
          slide={currentSlide}
          designSystem={designSystem}
          slideIndex={index}
          totalSlides={slides.length}
          deckTitle={deckTitle}
          assets={assets}
          interactive={false}
        />
      </div>

      {/* Subtle Floating Control Pill */}
      <div className="fixed bottom-5 left-1/2 z-[101] flex -translate-x-1/2 items-center gap-2 rounded-full border border-white/15 bg-black/70 px-3 py-1.5 text-xs text-white/90 opacity-45 backdrop-blur-xl transition-opacity duration-200 hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          data-testid="present-prev-btn"
          onClick={goPrev}
          disabled={index === 0}
          aria-label="上一页"
          className="rounded-full p-1.5 text-white/85 transition hover:bg-white/15 disabled:opacity-30"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>

        <span
          data-testid="present-counter"
          className="min-w-[60px] text-center font-medium tabular-nums text-white"
        >
          {String(index + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
        </span>

        <button
          type="button"
          data-testid="present-next-btn"
          onClick={goNext}
          disabled={index >= slides.length - 1}
          aria-label="下一页"
          className="rounded-full p-1.5 text-white/85 transition hover:bg-white/15 disabled:opacity-30"
        >
          <ChevronRight className="h-4 w-4" />
        </button>

        <div className="mx-1 h-4 w-px bg-white/20" />

        <button
          type="button"
          data-testid="exit-present-btn"
          onClick={onClose}
          className="inline-flex items-center gap-1 rounded-full bg-white/15 px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-white/25"
        >
          <X className="h-3.5 w-3.5" />
          <span>退出放映 (ESC)</span>
        </button>
      </div>
    </div>
  );
}
