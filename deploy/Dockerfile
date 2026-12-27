# Sato Agent in a container. Build from the repository root:
#   docker build -f deploy/Dockerfile -t sato-agent:local .
#
# NODE_VERSION is the Node of the base image. A Dockerfile cannot read package.json before it picks its
# base image, so the default below is package.json's minimum, and another one is passed in:
#   --build-arg NODE_VERSION=22
# The build stops if the base image is older than package.json's engines.node.
#
# No key, wallet or token is copied in or set here. The wallet is made at run time, in the /data volume.
ARG NODE_VERSION=20.18

FROM node:${NODE_VERSION}-bookworm-slim

WORKDIR /app
COPY package.json npm-shrinkwrap.json ./
RUN node -e 'const range = require("./package.json").engines.node; \
const parts = (v) => v.split(".").map(Number); \
const older = (a, b) => [0, 1, 2].map((i) => (a[i] || 0) - (b[i] || 0)).find((d) => d !== 0) < 0; \
const floors = range.split("||").map((r) => parts(r.match(/\d+(\.\d+){0,2}/)[0])); \
if (floors.every((f) => older(parts(process.versions.node), f))) { \
  console.error("Node " + process.versions.node + " is older than engines.node " + range + ". Pass --build-arg NODE_VERSION=<newer>."); \
  process.exit(1); \
}'
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# The files the npm package publishes (package.json "files").
COPY bin ./bin
COPY src ./src
COPY skills ./skills
COPY docs ./docs
COPY BOT.md README.md LICENSE CHANGELOG.md TRADEMARKS.md server.json ./

RUN chmod 755 /app/bin/sato-agent.js \
    && ln -s /app/bin/sato-agent.js /usr/local/bin/sato-agent \
    && mkdir /data && chmod 700 /data && chown node:node /data

# SATO_AGENT_KEYSTORE=file: a container has no operating-system keychain, so a wallet's keys are kept
# in its wallet.json, in the volume.
ENV SATO_AGENT_HOME=/data \
    SATO_AGENT_KEYSTORE=file \
    NODE_ENV=production

VOLUME ["/data"]
USER node

ENTRYPOINT ["sato-agent"]
CMD ["doctor"]
