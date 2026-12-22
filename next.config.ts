import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { NextConfig } from "next";

const require = createRequire(resolve("package.json"));
const tailwindTurbopackLoader = require.resolve("@tailwindcss/turbopack");

const additionalDevOrigins = (process.env.ALLOWED_DEV_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    agentUpgrade: "security",
  },
  allowedDevOrigins: ["127.0.0.1", "localhost", '192.168.10.117', ...additionalDevOrigins],
  images: {
    remotePatterns: [{ protocol: "https", hostname: "images.unsplash.com" }],
  },
  turbopack: {
    rules: {
      "./src/app/globals.css": {
        loaders: [tailwindTurbopackLoader],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
