FROM node:20-alpine

# ffmpeg for audio/video pre-processing; whisper.cpp must be provided
# externally (mount the binary + model, or extend this image).
RUN apk add --no-cache ffmpeg curl

WORKDIR /app

# Backend deps first for better layer caching.
COPY backend/package.json backend/package-lock.json* ./backend/
RUN cd backend && npm ci --no-audit --no-fund

# Source.
COPY backend ./backend
COPY frontend ./frontend

ENV NODE_ENV=production \
    PORT=3000 \
    FRONTEND_DIR=/app/frontend \
    UPLOAD_DIR=/tmp/ai-ui-uploads \
    AUDIT_DIR=/var/log/ai-ui \
    MEDIA_PUBLIC_DIR=/var/lib/ai-ui/media \
    AI_CLI_SANDBOX=/tmp/ai-ui-sandbox

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/health || exit 1

WORKDIR /app/backend
CMD ["npx", "tsx", "server.ts"]
