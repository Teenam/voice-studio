import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import type { Plugin } from "vite"

// Content Security Policy for the built site only: the dev server needs inline scripts for hot reload.
// Keeps an injected script from sending the OpenRouter key anywhere but the hosts listed here.
// cdn.jsdelivr.net + storage.googleapis.com: the MediaPipe sound tagger (sound-tagger.ts);
// huggingface.co / *.hf.co: Whisper model downloads (stt-worker.ts); api.github.com and www.googleapis.com
// (Drive): take uploads (sync-targets.ts); the Google sign-in itself is a page redirect, not a fetch; blob: the AudioWorklet module.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: data:",
  "connect-src 'self' https://openrouter.ai https://api.github.com https://www.googleapis.com https://cdn.jsdelivr.net https://storage.googleapis.com https://huggingface.co https://*.huggingface.co https://*.hf.co",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ")

const csp = (): Plugin => ({
  name: "csp",
  apply: "build",
  transformIndexHtml: html =>
    html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
})

export default defineConfig({
  base: "/voice-studio/",
  plugins: [react(), csp()],
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@huggingface/transformers"] },
})
