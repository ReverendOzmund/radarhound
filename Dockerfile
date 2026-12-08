FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
EXPOSE 8686
# Listen on IPv6 and IPv4 when the container has IPv6 (rootless Podman forwards "localhost" as ::1, and a
# server only on IPv4 answers that with an empty reply), and on IPv4 alone when it doesn't (Docker's default).
CMD ["sh", "-c", "if python -c 'import socket; socket.socket(socket.AF_INET6).bind((\"::\", 0))' 2>/dev/null; then exec uvicorn app.main:app --host :: --port 8686; else exec uvicorn app.main:app --host 0.0.0.0 --port 8686; fi"]
