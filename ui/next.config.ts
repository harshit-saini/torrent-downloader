import path from "node:path";
import type { NextConfig } from "next";

// The player lives next to this folder, so the build has to look one level up.
const root = path.join(__dirname, "..");

const config: NextConfig = {
  turbopack: { root },
  outputFileTracingRoot: root,
};

export default config;
