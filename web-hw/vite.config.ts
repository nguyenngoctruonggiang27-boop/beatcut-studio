import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ffmpegCoreEsmDir = path.resolve(__dirname, "node_modules/@ffmpeg/core/dist/esm");

function ffmpegCoreAssetsPlugin(): Plugin {
  const mimeFor = (file: string) => (file.endsWith(".wasm") ? "application/wasm" : "application/javascript");
  const attachMiddleware = (middlewares: { use: Function }) => {
    middlewares.use((req: { url?: string }, res: { statusCode: number; setHeader: Function; end: Function }, next: Function) => {
      const cleanUrl = (req.url || "").split("?")[0];
      if (!cleanUrl.startsWith("/ffmpeg/")) return next();
      const name = path.basename(cleanUrl);
      if (name !== "ffmpeg-core.js" && name !== "ffmpeg-core.wasm") return next();
      const src = path.join(ffmpegCoreEsmDir, name);
      if (!fs.existsSync(src)) return next();
      res.statusCode = 200;
      res.setHeader("Content-Type", mimeFor(name));
      res.setHeader("Cache-Control", "public, max-age=86400");
      fs.createReadStream(src).pipe(res);
    });
  };

  return {
    name: "ffmpeg-core-assets",
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
    closeBundle() {
      const outDir = path.resolve(__dirname, "dist/ffmpeg");
      fs.mkdirSync(outDir, { recursive: true });
      for (const name of ["ffmpeg-core.js", "ffmpeg-core.wasm"]) {
        const src = path.join(ffmpegCoreEsmDir, name);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(outDir, name));
        }
      }
    },
  };
}

export default defineConfig({
  base: "/",
  plugins: [ffmpegCoreAssetsPlugin()],
  optimizeDeps: {
    exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/core"],
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    target: "es2022",
  },
});
