FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
EXPOSE 8686
# app/serve.py listens on IPv4 and IPv6 together when the machine has IPv6, IPv4 alone when it doesn't
CMD ["python", "-m", "app.serve"]
