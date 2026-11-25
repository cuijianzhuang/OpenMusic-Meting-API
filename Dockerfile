FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

FROM node:22-alpine
WORKDIR /app

ARG UID=1010
ARG GID=1010
ARG PORT=3000

ENV UID=${UID}
ENV GID=${GID}
ENV PORT=${PORT}

RUN apk add --no-cache su-exec chromium nss freetype harfbuzz ca-certificates \
    && addgroup -g ${GID} --system meting \
    && adduser -G meting --system -D -s /bin/sh -u ${UID} meting

COPY --from=builder /app /app

RUN sed -i 's/\r$//' /app/docker-entrypoint.sh \
    && chmod +x /app/docker-entrypoint.sh \
    && mkdir -p /app/data \
    && chown -R meting:meting /app

ENTRYPOINT ["/app/docker-entrypoint.sh"]

EXPOSE ${PORT}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 || exit 1

CMD ["node", "/app/node.js"]
