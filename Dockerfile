FROM oven/bun:1-alpine AS web-build
WORKDIR /src/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build

FROM python:3.15-slim
WORKDIR /app
RUN groupadd -r morphbot && useradd -r -g morphbot -d /var/lib/morph-usage-bot morphbot \
    && mkdir -p /var/lib/morph-usage-bot /etc/morph-usage-bot \
    && chown -R morphbot:morphbot /var/lib/morph-usage-bot
COPY bot.py web.py ./
COPY --from=web-build /src/web/dist ./web-dist
USER morphbot
ENV WEB_HOST=0.0.0.0 WEB_PORT=8788
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8788/healthz', timeout=3)" || exit 1
CMD ["python3", "/app/web.py", "--host", "0.0.0.0", "--port", "8788"]
