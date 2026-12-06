/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // R1-FIX: instrumentation.ts (auto-detected by Next 15) runs
  // assertStartupConfig() at boot — no experimental flag needed.
};

export default nextConfig;
