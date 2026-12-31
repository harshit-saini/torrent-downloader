# Two images: "downloader" fetches torrents and "converter" makes HLS streams.

FROM python:3.13-slim AS downloader
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt libtorrent==2.1.3
RUN useradd --create-home worker && mkdir /data && chown worker /data
ENV WORK_DIR=/data PYTHONUNBUFFERED=1
COPY job.py worker.py ./
USER worker
CMD ["python", "worker.py"]

# Ubuntu, for its ffmpeg package.
FROM ubuntu:24.04 AS converter
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3-venv \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m venv /venv
COPY requirements.txt .
RUN /venv/bin/pip install --no-cache-dir -r requirements.txt
RUN useradd --create-home worker && mkdir /data && chown worker /data
ENV WORK_DIR=/data PYTHONUNBUFFERED=1
COPY job.py converter.py ./
USER worker
CMD ["/venv/bin/python", "converter.py"]
