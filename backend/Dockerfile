FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1

# Set working directory
WORKDIR /app

# Build context is backend/.
COPY requirements.txt .

# Install Python dependencies
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

EXPOSE 8000

ENTRYPOINT ["/app/entrypoint.sh"]
