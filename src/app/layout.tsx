import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: '幻构 · SlideCraft — 杂志级原生可编辑演示文稿引擎',
  description:
    '从文档提炼、参考图还原到画布精修，一次交付原生可编辑演示文稿。',
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('slidecraft_ui_theme_v1');if(t==='dark'){document.documentElement.classList.add('dark');}else{document.documentElement.classList.remove('dark');}}catch(e){}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-white text-[#1D1D1F] antialiased selection:bg-[#0071E3]/15 selection:text-[#0071E3] dark:bg-[#050507] dark:text-[#F5F5F7] dark:selection:bg-white/20 dark:selection:text-white">
        {children}
      </body>
    </html>
  );
}
