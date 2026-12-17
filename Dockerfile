# ---------- 1. Build the frontend (Vite) ----------
FROM node:22-slim AS frontend

WORKDIR /build

COPY package.json package-lock.json vite.config.js ./
RUN npm ci

COPY frontend ./frontend
RUN npm run build


# ---------- 2. Run the API (FastAPI), serving the built frontend ----------
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /srv

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY --from=frontend /build/frontend/dist ./frontend/dist

# Render provides PORT (default 10000).
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-10000}"]
