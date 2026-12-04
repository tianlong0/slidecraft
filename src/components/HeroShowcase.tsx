'use client';

import React from 'react';

interface HeroShowcaseProps {
  onLaunchDemo: () => void;
  loadingDemo?: boolean;
}

const LIGHT_BARS = [
  { primary: 92, secondary: 52 },
  { primary: 48, secondary: 72 },
  { primary: 84, secondary: 36 },
  { primary: 60, secondary: 42 },
  { primary: 76, secondary: 64 },
  { primary: 68, secondary: 46 },
];

const DARK_BARS = [
  { fill: 88 },
  { fill: 64 },
  { fill: 44 },
  { fill: 74 },
];

export function HeroShowcase({ onLaunchDemo, loadingDemo }: HeroShowcaseProps) {
  return (
    <section
      aria-label="成片效果预览"
      className="relative mx-auto mt-10 w-full max-w-[600px] sm:mt-12"
    >
      {/* Centerpiece Apple Keynote-Framed Interactive Slide Card */}
      <button
        type="button"
        onClick={onLaunchDemo}
        disabled={loadingDemo}
        aria-label="点击进入 9 页示范文稿精修工作台"
        className="group relative block w-full rounded-[24px] border border-black/[0.08] bg-white p-2.5 text-left shadow-[0_24px_60px_-20px_rgba(0,0,0,0.10),0_2px_10px_rgba(0,0,0,0.03)] transition-all duration-300 hover:-translate-y-0.5 hover:border-black/[0.14] hover:shadow-[0_32px_72px_-20px_rgba(0,0,0,0.14),0_4px_14px_rgba(0,0,0,0.04)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]/40 disabled:cursor-wait dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-[0_32px_80px_-20px_rgba(0,0,0,0.80)] dark:hover:border-white/[0.16] dark:focus-visible:ring-[#0A84FF]/50"
      >
        {/* Inner Slide Surface (16:10 Keynote Slide) */}
        <div className="relative aspect-[16/10] w-full overflow-hidden rounded-[16px] bg-[#F5F3EE] ring-1 ring-inset ring-black/[0.05] transition-colors duration-300 dark:bg-[#1C1C1E] dark:ring-white/[0.07]">
          {/* Subtle Studio Glass Sheen in Dark Mode */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 hidden dark:block"
            style={{
              background:
                'linear-gradient(120deg, rgba(255,255,255,0.045) 0%, rgba(255,255,255,0.015) 50%, rgba(0,0,0,0.28) 50.3%, rgba(0,0,0,0.12) 100%)',
            }}
          />

          {/* Slide Inner Padding & Editorial Grid */}
          <div className="relative z-10 flex h-full flex-col justify-between px-6 py-5 sm:px-9 sm:py-7">
            {/* Top Eyebrow */}
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-[#6E6E73] dark:text-[#8E8E93]">
                DESIGN &amp; METRIC
              </span>

              <span className="text-[11px] font-medium text-[#0071E3] opacity-0 transition-opacity duration-200 group-hover:opacity-100 dark:text-[#0A84FF]">
                {loadingDemo ? '正在载入工作台...' : '点击体验在线编辑 →'}
              </span>
            </div>

            {/* Center 2-Column Editorial Composition */}
            <div className="my-auto grid grid-cols-12 items-center gap-4 pt-1 sm:gap-6">
              {/* Left Column: Headline & Caption */}
              <div className="col-span-7">
                <h2 className="text-[17px] font-semibold leading-[1.3] tracking-[-0.025em] text-[#1D1D1F] sm:text-[24px] dark:text-[#F5F5F7]">
                  <span className="block whitespace-nowrap">博观约取，厚积薄发</span>
                  <span className="block whitespace-nowrap">智能演示创作</span>
                </h2>
                <p className="mt-2.5 text-[11px] leading-[1.55] text-[#6E6E73] sm:mt-3 sm:text-[12.5px] dark:text-[#A1A1A6]">
                  以 AI 还原真实商业演示与杂志级排版
                </p>
              </div>

              {/* Right Column: Hero KPI + Minimalist Horizontal Metric Bars */}
              <div className="col-span-5 flex flex-col justify-center pl-1 sm:pl-2">
                <div className="text-[30px] font-semibold leading-none tracking-[-0.035em] text-[#A68957] tabular-nums sm:text-[42px] dark:text-[#D8BA8A]">
                  4.6×
                </div>

                {/* Minimalist Horizontal Bar Chart */}
                <div className="mt-4 sm:mt-5">
                  {/* Light Mode Editorial Bar Matrix */}
                  <div className="relative py-0.5 dark:hidden">
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 flex justify-between opacity-35"
                    >
                      <span className="h-full w-px bg-[#D3CEC5]" />
                      <span className="h-full w-px bg-[#D3CEC5]" />
                      <span className="h-full w-px bg-[#D3CEC5]" />
                      <span className="h-full w-px bg-[#D3CEC5]" />
                    </div>
                    <div className="relative space-y-[5px] sm:space-y-[6px]">
                      {LIGHT_BARS.map((bar, idx) => (
                        <div key={idx} className="space-y-[2px] sm:space-y-[2.5px]">
                          <div
                            className="h-[2px] rounded-full bg-[#2C2C2E] sm:h-[2.2px]"
                            style={{ width: `${bar.primary}%` }}
                          />
                          <div
                            className="h-[1.5px] rounded-full bg-[#B4B0A8]"
                            style={{ width: `${bar.secondary}%` }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Dark Mode Champagne Luminous Hairline Bars */}
                  <div className="hidden space-y-2.5 dark:block">
                    {DARK_BARS.map((bar, idx) => (
                      <div
                        key={idx}
                        className="relative h-[2.2px] w-full overflow-hidden rounded-full bg-white/[0.08]"
                      >
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${bar.fill}%`,
                            background:
                              'linear-gradient(90deg, rgba(168,140,94,0.85) 0%, #EFE0C2 100%)',
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Bottom breathing spacer */}
            <div className="h-1" />
          </div>
        </div>
      </button>
    </section>
  );
}
