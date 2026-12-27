# FaceVault web / PWA server (multi-person, on-device face matching)
FROM python:3.15-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FACEVAULT_DATA=/data \
    FACEVAULT_EXPORT_DIR=/export

WORKDIR /app

# OpenCV runtime libraries (the Python wheel still links against libGL / libglib).
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libsm6 libxext6 libxrender1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py FaceVault.spec ./
COPY backend ./backend
COPY static ./static
COPY models ./models

RUN mkdir -p /data /export
VOLUME ["/data", "/export"]
EXPOSE 8765

# Set FACEVAULT_ACCESS_KEY to protect a public deployment. If omitted on a
# non-loopback host, FaceVault generates a key and prints it in the logs.
CMD ["python", "app.py", "--server", "--host", "0.0.0.0", "--port", "8765"]
