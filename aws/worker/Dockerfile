FROM python:3.13-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

RUN useradd --create-home worker && mkdir /data && chown worker /data
USER worker
ENV WORK_DIR=/data PYTHONUNBUFFERED=1

COPY worker.py .
CMD ["python", "worker.py"]
