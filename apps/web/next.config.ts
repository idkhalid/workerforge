import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@workerforge/shared"],
  reactStrictMode: true
};

export default nextConfig;
