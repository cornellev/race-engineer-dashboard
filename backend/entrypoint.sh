#!/usr/bin/env bash
set -e

echo "Using Zenoh router at ${ZENOH_CONNECT:-tcp/127.0.0.1:7447}"

exec uvicorn main:app --host 0.0.0.0 --port 8000
