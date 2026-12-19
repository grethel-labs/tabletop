# The tabletop portal as an image: Debian, Node.js from nodejs.org (checked against
# container/node.sha256), the built portal and its production dependencies, tini as
# PID 1 so that Foundry's processes are reaped. No Foundry file and no secret: the portal
# downloads Foundry at run time into the cache volume with the owner's account.
#
#   docker build -f container/Dockerfile -t tabletop .
#
# The build context is the repository root (or, in CI before the portal has a build,
# scripts/stub-portal with container/ copied in).

# debian:trixie-20261218-slim
ARG BASE=docker.io/library/debian@sha256:00c35bfc1a290d7051b4578277483e0d386a7e89d18490173875d510fb2688cb

FROM ${BASE} AS build
ARG TARGETARCH
ARG VERSION=0.0.0
ARG NODE_VERSION=24.24.0
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update -q; \
    apt-get install -y -q --no-install-recommends ca-certificates curl xz-utils; \
    rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/node
COPY container/node.sha256 node.sha256
RUN set -eu; \
    case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "no Node.js for $TARGETARCH"; exit 1 ;; esac; \
    file="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    curl --fail --silent --show-error --location --proto '=https' -o "$file" "https://nodejs.org/dist/v${NODE_VERSION}/$file"; \
    grep "  $file\$" node.sha256 > "$file.sha256"; \
    sha256sum --check --strict "$file.sha256"; \
    mkdir /opt/node; \
    tar -xJf "$file" -C /opt/node --strip-components=1; \
    rm "$file"
ENV PATH=/opt/node/bin:$PATH
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN set -eu; \
    npm pkg set "version=${VERSION}"; \
    npm run build; \
    npm prune --omit=dev --no-audit --no-fund; \
    mkdir /out; \
    mkdir -p node_modules; \
    cp -a package.json package-lock.json dist node_modules /out/; \
    mkdir -p /out/assets; \
    cp -a assets/brand /out/assets/; \
    if [ -f LICENSE ]; then cp LICENSE /out/; fi; \
    test -f /out/dist/main.js

FROM ${BASE}
ARG VERSION=0.0.0
ARG REVISION=unknown
RUN set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update -q; \
    apt-get upgrade -y -q; \
    apt-get install -y -q --no-install-recommends ca-certificates tini; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
COPY --from=build /opt/node/bin/node /usr/local/bin/node
COPY --from=build /opt/node/LICENSE /usr/local/share/doc/node/LICENSE
COPY --from=build /out/ /app/
RUN set -eu; \
    groupadd --gid 1000 tabletop; \
    useradd --uid 1000 --gid 1000 --no-create-home --home-dir /data --shell /usr/sbin/nologin tabletop; \
    mkdir -p /data/cache; \
    chown -R 1000:1000 /data; \
    chmod 0700 /data; \
    node --version

LABEL org.opencontainers.image.title="tabletop" \
      org.opencontainers.image.description="A campaign portal for Foundry VTT: sign-in through the fleet, one table per license" \
      org.opencontainers.image.source="https://github.com/grethel-labs/tabletop" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

ENV NODE_ENV=production \
    TABLETOP_DATA_DIR=/data \
    TABLETOP_CACHE_DIR=/data/cache
USER 1000:1000
WORKDIR /app
VOLUME ["/data", "/data/cache"]
EXPOSE 8080
STOPSIGNAL SIGTERM
# -g: a signal goes to the whole process group, so Foundry's processes get it too.
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/usr/local/bin/node", "dist/main.js"]
