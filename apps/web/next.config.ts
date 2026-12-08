import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@myagent/protocol-sdk"]
};

export default nextConfig;
