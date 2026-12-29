# The bundled Linux ARM64 SQLite addon needs glibc 2.38 or newer. Keep both stages on the same Debian release.
FROM node:24-trixie AS build
WORKDIR /build
COPY package.json yarn.lock .yarnrc.yml tsconfig.base.json ./
COPY .yarn/patches .yarn/patches
COPY apps/api apps/api
COPY packages packages
RUN corepack enable && yarn install --immutable && yarn build
RUN chmod -R a+rX apps packages && chmod a+r package.json tsconfig.base.json
FROM build AS demo
COPY --chmod=0644 config.yaml ./
COPY --chmod=0644 LICENSE.txt THIRD_PARTY_LICENSES.txt THIRD_PARTY_NOTICES.md ./
COPY examples/notes examples/notes
RUN chmod -R a+rX examples && mkdir -p .local && chown node:node .local
WORKDIR /build/apps/api
USER node
RUN --network=none test -r ../../config.yaml && test -r package.json && node -e "require('better-sqlite3')(':memory:').exec('SELECT 1').close()"
CMD ["node","--conditions=development","--import","tsx","../../examples/notes/seed.mts","--apply","--boards"]

FROM build AS runtime-deps
RUN yarn workspaces focus @billing/api --production
# Preserve Yarn's workspace links and any package-local dependencies. Only ship
# the compiled application, migrations and its runtime workspaces.
RUN set -eu; \
    for workspace in apps/api packages/core packages/types; do \
        mkdir -p "/runtime/$workspace"; \
        cp -a "$workspace/package.json" "$workspace/dist" "/runtime/$workspace/"; \
        find "/runtime/$workspace/dist" -type f \( -name '*.map' -o -name '*.d.ts' \) -delete; \
        if [ -d "$workspace/node_modules" ]; then cp -a "$workspace/node_modules" "/runtime/$workspace/"; fi; \
    done

FROM node:24-trixie-slim
WORKDIR /app
COPY --from=runtime-deps /build/node_modules node_modules
COPY --from=runtime-deps /runtime/ ./
COPY --chmod=0644 config.yaml package.json ./
COPY --chmod=0644 LICENSE.txt THIRD_PARTY_LICENSES.txt THIRD_PARTY_NOTICES.md ./
WORKDIR /app/apps/api
ENV BILLING_CONFIG_DIR=/app
USER node
RUN --network=none test -r ../../config.yaml && test -r package.json && node -e "require('better-sqlite3')(':memory:').exec('SELECT 1').close()"
EXPOSE 4001
ENTRYPOINT ["node"]
CMD ["dist/index.js"]
