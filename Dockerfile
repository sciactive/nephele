# syntax=docker/dockerfile:1

FROM node:lts-alpine

ARG VERSION

LABEL org.opencontainers.image.authors="https://sciactive.com"
LABEL org.opencontainers.image.title="Nephele Serve"
LABEL org.opencontainers.image.description="A WebDAV server."
LABEL org.opencontainers.image.version=${VERSION}
LABEL org.opencontainers.image.url="https://forge.sciactive.com/sciactive/nephele"
LABEL org.opencontainers.image.source="https://forge.sciactive.com/sciactive/nephele"
LABEL org.opencontainers.image.licenses="Apache-2.0"

# Node and PM2 environment variables.
ENV WORKERS=8
ENV NODE_ENV=production

# Nephele environment variables.
ENV SERVER_ROOT=/data/
ENV UPDATE_CHECK=false

VOLUME ["/data"]

RUN apk add --update --no-cache python3 build-base && \
  npm i -g pm2 nephele-serve@${VERSION} && \
  apk del python3 build-base

EXPOSE 80
EXPOSE 443

CMD pm2-runtime start -i $WORKERS nephele-serve -- $SERVER_ROOT

# Note to future Hunter: This is the command to build for both amd64 and arm64 and push to Docker Hub.
#  VERSION=$(docker run --rm -i ghcr.io/jqlang/jq:latest < lerna.json -r '.version') docker buildx build --build-arg VERSION=$VERSION --platform linux/amd64,linux/arm64 -t sciactive/nephele:latest -t sciactive/nephele:$VERSION-$(TZ=America/Los_Angeles date "+%Y%m%d-%H%M%S") --push .
# You need buildx and qemu: https://stackoverflow.com/a/76129784/664915
#  sudo dnf install -y qemu-system-arm qemu-system-aarch64 qemu-user-static-aarch64
