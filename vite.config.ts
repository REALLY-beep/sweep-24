import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
  channel?: string;
};

/** Политика CSP для собранного интерфейса (дублируется заголовком в Fastify). */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join("; ");

/**
 * В dev-режиме Vite вставляет inline-скрипты HMR, поэтому CSP-мета добавляется
 * только в production-сборку. В Electron и на сервере тот же CSP приходит заголовком.
 */
function cspMetaPlugin(): Plugin {
  return {
    name: "sweep-csp-meta",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const meta = `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`;
        return html.includes("</head>") ? html.replace("</head>", `    ${meta}\n  </head>`) : html;
      }
    }
  };
}

/**
 * Кладёт рядом с JS/CSS собранного бандла версии .br и .gz. Fastify (@fastify/static,
 * preCompressed: true) отдаёт их по Accept-Encoding, поэтому через медленный туннель
 * уходит сжатый бандл, а не ~500 КБ исходного JS.
 */
function precompressAssetsPlugin(): Plugin {
  return {
    name: "sweep-precompress-assets",
    apply: "build",
    enforce: "post",
    writeBundle(options, bundle) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve("dist");
      for (const fileName of Object.keys(bundle)) {
        if (!/\.(?:js|css|svg|json)$/i.test(fileName)) continue;
        const fullPath = path.join(outDir, fileName);
        if (!fs.existsSync(fullPath)) continue;
        const data = fs.readFileSync(fullPath);
        if (data.byteLength < 1024) continue;
        fs.writeFileSync(`${fullPath}.br`, zlib.brotliCompressSync(data));
        fs.writeFileSync(`${fullPath}.gz`, zlib.gzipSync(data, { level: 9 }));
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), cspMetaPlugin(), precompressAssetsPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_CHANNEL__: JSON.stringify(pkg.channel ?? "public")
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8790",
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: "dist",
    sourcemap: false
  }
});
