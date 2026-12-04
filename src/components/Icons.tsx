'use client';

import React from 'react';

interface IconProps {
  className?: string;
}

/**
 * Faceted architectural hexagon prism brand mark.
 * Pure CSS dark-mode switching guarantees zero Frame-0 flash on dark reloads.
 */
export function BrandPrismLogo({ className = 'h-6 w-6' }: IconProps) {
  return (
    <span className={`relative inline-flex shrink-0 ${className}`} aria-hidden="true">
      {/* Light mode: architectural graphite-obsidian facets */}
      <svg
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="h-full w-full dark:hidden"
      >
        <polygon points="16,2 28,9 16,16" fill="#5A5A63" />
        <polygon points="28,9 28,23 16,16" fill="#232328" />
        <polygon points="28,23 16,30 16,16" fill="#0F0F12" />
        <polygon points="16,30 4,23 16,16" fill="#2E2E35" />
        <polygon points="4,23 4,9 16,16" fill="#787883" />
        <polygon points="4,9 16,2 16,16" fill="#A6A6B0" />
        <path
          d="M16 2L28 9V23L16 30L4 23V9L16 2Z"
          stroke="rgba(0,0,0,0.08)"
          strokeWidth="0.75"
          strokeLinejoin="round"
        />
      </svg>

      {/* Dark mode: brushed titanium-silver facets */}
      <svg
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="hidden h-full w-full dark:block"
      >
        <polygon points="16,2 28,9 16,16" fill="#C4C4CE" />
        <polygon points="28,9 28,23 16,16" fill="#7D7D87" />
        <polygon points="28,23 16,30 16,16" fill="#474750" />
        <polygon points="16,30 4,23 16,16" fill="#63636D" />
        <polygon points="4,23 4,9 16,16" fill="#D2D2DA" />
        <polygon points="4,9 16,2 16,16" fill="#F4F4F7" />
        <path
          d="M16 2L28 9V23L16 30L4 23V9L16 2Z"
          stroke="rgba(255,255,255,0.22)"
          strokeWidth="0.75"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** Crisp geometric sun icon for theme switch */
export function SunGlyph({ className = 'h-3.5 w-3.5' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="3.4" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M10 2.5V4.2M10 15.8V17.5M2.5 10H4.2M15.8 10H17.5M4.7 4.7L5.9 5.9M14.1 14.1L15.3 15.3M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Crisp geometric crescent moon icon for theme switch */
export function MoonGlyph({ className = 'h-3.5 w-3.5' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2a6.5 6.5 0 1 0 8.4 8.4Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Light mode composer icon: arrow down into minimal tray ("导入资料") */
export function ImportTrayIcon({ className = 'h-4 w-4' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M10 3.5V12.5M10 12.5L6.75 9.25M10 12.5L13.25 9.25"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4 13.25V14.75C4 15.58 4.67 16.25 5.5 16.25H14.5C15.33 16.25 16 15.58 16 14.75V13.25"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Dark mode composer icon: arrow up out of minimal tray ("上传文件") */
export function UploadTrayIcon({ className = 'h-4 w-4' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M10 12.5V3.5M10 3.5L6.75 6.75M10 3.5L13.25 6.75"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4 13.25V14.75C4 15.58 4.67 16.25 5.5 16.25H14.5C15.33 16.25 16 15.58 16 14.75V13.25"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Light mode composer icon: crisp minimal edit/frame glyph ("设计质感") */
export function DesignStyleIcon({ className = 'h-4 w-4' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M11 4.25H5.75C4.65 4.25 3.75 5.15 3.75 6.25V14.25C3.75 15.35 4.65 16.25 5.75 16.25H13.75C14.85 16.25 15.75 15.35 15.75 14.25V9"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.3 3.7C14.85 3.15 15.75 3.15 16.3 3.7C16.85 4.25 16.85 5.15 16.3 5.7L10.35 11.65L7.75 12.25L8.35 9.65L14.3 3.7Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Dark mode composer icon: crisp architectural isometric cube ("选择质感") */
export function PrismCubeIcon({ className = 'h-4 w-4' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M10 2.75L16.25 6.35V13.65L10 17.25L3.75 13.65V6.35L10 2.75Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M3.75 6.35L10 10L16.25 6.35M10 10V17.25"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Light left floating pill micro-badge: crisp vector editable layer icon (zero AI texture) */
export function LightEditableBadgeIcon({ className = 'h-[18px] w-[18px]' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1"
        width="18"
        height="18"
        rx="5"
        fill="#EAF7F0"
        stroke="#C4E8D4"
        strokeWidth="1"
      />
      <path
        d="M12.65 5.85L14.15 7.35L8.4 13.1L6.3 13.7L6.9 11.6L12.65 5.85Z"
        stroke="#17854B"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Light right floating pill leading mark: crisp minimalist vector export-arrow glyph */
export function LightExportLeadIcon({ className = 'h-[15px] w-[15px]' }: IconProps) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M9 11.25V3.25M9 3.25L6.25 6M9 3.25L11.75 6"
        stroke="#188A52"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3.5 11.5V13.25C3.5 14.08 4.17 14.75 5 14.75H13C13.83 14.75 14.5 14.08 14.5 13.25V11.5"
        stroke="#188A52"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Light right floating pill trailing flat vector .pptx slide document mark */
export function LightPptxDocBadgeIcon({ className = 'h-[18px] w-[18px]' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M4.5 2.75H12.2L15.75 6.3V16.25C15.75 16.8 15.3 17.25 14.75 17.25H4.5C3.95 17.25 3.5 16.8 3.5 16.25V3.75C3.5 3.2 3.95 2.75 4.5 2.75Z"
        fill="#F4ECE0"
        stroke="#C4A06B"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      <path
        d="M12 2.9V6.5H15.6"
        stroke="#C4A06B"
        strokeWidth="1.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="6" y="9.1" width="3.2" height="3.2" rx="0.6" fill="#A1783C" />
      <path
        d="M10.8 9.8H13.4M10.8 11.9H13.4M6 14.3H13.4"
        stroke="#A1783C"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Dark right floating pill leading mark: single razor-sharp vector presentation slide badge (zero AI blur) */
export function DarkExportBadgeIcon({ className = 'h-[18px] w-[18px]' }: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect
        x="1"
        y="1"
        width="18"
        height="18"
        rx="5"
        fill="#192620"
        stroke="#305744"
        strokeWidth="1"
      />
      <rect
        x="4.5"
        y="5.25"
        width="11"
        height="7"
        rx="1.25"
        stroke="#5EC490"
        strokeWidth="1.35"
      />
      <path
        d="M10 12.25V14.75M7.5 14.75H12.5"
        stroke="#5EC490"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}
