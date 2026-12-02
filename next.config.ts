import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 自托管单实例部署：产物包含 server.js 与最小 node_modules
  output: "standalone",
  poweredByHeader: false,
  experimental: {
    // How long a page fetched on link intent (`IntentLink`) stays usable. The
    // shortest Next.js allows: these pages show live publication state.
    staleTimes: { static: 30 },
  },
  // 迁移期显式关闭，鉴权页面全部按动态渲染处理
  cacheComponents: false,
  // 原生/装饰器依赖交由 Node 直接 require，避免被 Turbopack 打包
  serverExternalPackages: ["@node-rs/argon2"],
  // create-next-app 生成的 Tailwind 4 接入方式（Turbopack loader）
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
