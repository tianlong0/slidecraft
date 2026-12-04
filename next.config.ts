import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  serverExternalPackages: [
    'playwright-core',
    'pptxgenjs',
    'mammoth',
    'unpdf',
    'jszip',
  ],
  experimental: {
    serverActions: {
      bodySizeLimit: '25mb',
    },
  },
};

export default nextConfig;
