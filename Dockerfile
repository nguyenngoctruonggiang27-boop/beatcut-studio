FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    BEATCUT_MODE=cloud \
    BEATCUT_NO_AUTOSHUTDOWN=1 \
    MAX_CONCURRENT_JOBS=1 \
    MAX_UPLOAD_MB=250 \
    PORT=7860 \
    BEATCUT_PORT=7860 \
    BEATCUT_FFMPEG_THREADS=1 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MALLOC_ARENA_MAX=2

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libsndfile1 \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 user
ENV HOME=/home/user \
    PATH="/home/user/.local/bin:${PATH}"

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir -r requirements.txt

COPY . .

RUN python -c "from bootstrap.shortcut import ensure_app_icon; ensure_app_icon()"

RUN mkdir -p /app/temp_work /app/exports /app/.beatcut_trash /app/presets /app/drop_zone && \
    chown -R user:user /app && \
    chmod -R 777 /app/temp_work /app/exports /app/.beatcut_trash /app/presets /app/drop_zone

USER user

EXPOSE 7860

CMD ["sh", "-c", "uvicorn server.app:app --host 0.0.0.0 --port ${PORT:-7860} --ws-ping-interval 15 --ws-ping-timeout 30"]
