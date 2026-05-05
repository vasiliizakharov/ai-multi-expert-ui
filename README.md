# AI Multi-Expert UI

Self-hosted, single-process web UI that wraps a local AI CLI agent (Claude Code, codex, or any compatible `--print --append-system-prompt` CLI) with **9 expert personas**, multimodal input (text / image / audio / video), and per-thread persistence in browser localStorage.

One Express + TypeScript process serves both the HTTP API and the static SPA — no build step, no separate frontend server.

## Features

- **9 expert personas** — IT engineer, security engineer, full-stack architect, UX designer, financial strategist, HR / talent acquisition, meteorologist (NWP), technical translator, DBA. Each persona is a tuned system prompt mounted at `--append-system-prompt`.
- **Multimodal input** — image (PNG/JPEG/WebP/GIF), audio (OGG/MP3/WAV/M4A), video (MP4/WebM/MOV/MKV). Audio is auto-transcribed with `whisper.cpp`; video has a thumbnail extracted via `ffmpeg` and an audio track transcribed.
- **Image / music generation** — optional outbound calls (e.g. Pollinations, ElevenLabs Music) gated behind env vars; disabled by default.
- **Threads in localStorage** — no server-side accounts; users keep their own chat history client-side.
- **Light / dark theme + accent palette** — runtime toggle.
- **Audit log** — JSON-lines audit of every CLI invocation, with 30-day rolling retention.
- **HTTPS proxy support** — set `HTTPS_PROXY` to route fetches via a corporate egress proxy (uses `undici.ProxyAgent`).

## Architecture

```
browser SPA  ──HTTP──▶  Express (server.ts)
                               │
                               │ spawn()
                               ▼
                       AI CLI agent (`claude` / codex / ...)
                               │
                               ▼
                          LLM provider
```

The CLI is launched in a per-process **sandbox dir** (`AI_CLI_SANDBOX`, default `/tmp/ai-ui-sandbox`) so it does not pick up the operator's global `~/.claude` config. `HOME` and `CLAUDE_CONFIG_DIR` are overridden for the child.

## Run with Docker

```bash
docker build -t ai-multi-expert-ui .
docker run --rm -p 3000:3000 \
  -e AI_CLI_BIN=/usr/local/bin/claude \
  -v ~/.claude:/root/.claude:ro \
  ai-multi-expert-ui
```

The image bundles the frontend; `FRONTEND_DIR` is preset.

## Run with pm2

```bash
cd backend
npm ci
PORT=3000 FRONTEND_DIR=$(pwd)/../frontend \
  pm2 start server.ts --name ai-ui --interpreter tsx
pm2 save
```

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | TCP port |
| `AI_CLI_BIN` (or legacy `CLAUDE_BIN`) | `claude` | Path to the AI CLI binary |
| `AI_CLI_MODEL` (or legacy `CLAUDE_MODEL`) | `opus` | Model alias passed via `--model` |
| `AI_CLI_TIMEOUT_MS` (or legacy `CLAUDE_TIMEOUT_MS`) | `180000` | Per-request timeout in ms |
| `AI_CLI_SANDBOX` | `/tmp/ai-ui-sandbox` | Working dir / fake `$HOME` for the CLI subprocess |
| `FRONTEND_DIR` | — | If set, the same process serves static SPA files from this dir |
| `UPLOAD_DIR` | `/tmp/ai-ui-uploads` | Where multipart uploads land (auto-cleaned hourly) |
| `AUDIT_DIR` | `/var/log/ai-ui` | Audit log directory |
| `MEDIA_PUBLIC_DIR` | `/var/lib/ai-ui/media` | Public dir served at `/media/...` for generated assets |
| `MAX_UPLOAD_MB` | `10` | Per-file upload size limit |
| `HTTPS_PROXY` / `HTTP_PROXY` | — | Egress proxy for outbound fetches (via `undici.ProxyAgent`) |
| `ELEVEN_API_KEY` | — | (optional) ElevenLabs Music API key — enables the music-generation button |
| `HF_TOKEN` | — | (optional) Hugging Face token — enables alternate image providers |

**No secret has a default value.** If you do not set `ELEVEN_API_KEY` / `HF_TOKEN`, those features remain disabled at runtime.

## Adding a persona

1. In `backend/server.ts`, add a `const P_<NAME> = \`...\`` system-prompt block.
2. Register it in `SYSTEM_PROMPTS`:
   ```ts
   const SYSTEM_PROMPTS: Record<string, string> = {
     // ...
     myrole: BASE_PROMPT + '\n\n' + P_MYROLE + RU_TAIL,
   };
   ```
3. In `frontend/index.html`, add an `<option value="myrole">…</option>` inside `#personaSel`.
4. No restart needed for the frontend (static); restart the backend so `SYSTEM_PROMPTS` reloads.

## API

- `POST /api/expert/analyze` — multipart `image` / `audio` / `video` + form fields `prompt`, `expertType` → JSON `{ text }`
- `POST /api/expert` — JSON `{ prompt, expertType }` → JSON `{ text }`
- `POST /api/image/generate` — `{ prompt }` → `{ url }` (only if image-gen enabled)
- `POST /api/music/generate` — `{ prompt }` → `{ url }` (requires `ELEVEN_API_KEY`)
- `GET  /health` — liveness probe

## License

MIT — see [LICENSE](LICENSE).
