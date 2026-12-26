# Multi-stage Dockerfile for building and running the Next.js app
# NODE_ENV must stay unset here: npm derives `omit=dev` from NODE_ENV=production,
# which would drop the devDependencies (tailwind, typescript) the build needs.
FROM node:22-alpine AS deps
WORKDIR /app

# npm ci installs the exact locked tree and fails on package-lock drift.
COPY package*.json ./
RUN npm ci --no-audit --no-fund

# Hot-reload target: full dependency tree, no production build — `next dev`
# compiles on demand.
FROM deps AS dev
ENV NODE_ENV=development
COPY . ./
CMD ["npm", "run", "dev"]

# Copy sources and build. Secrets are injected at runtime, never baked in.
FROM deps AS builder
COPY . ./
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Run as an unprivileged user
RUN addgroup -g 1001 -S nodejs && adduser -u 1001 -S nextjs -G nodejs

# Standalone output bundles only the traced runtime deps + server.js
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# pdfjs-dist evaluates `new DOMMatrix()` at module scope and gets DOMMatrix from
# the optional @napi-rs/canvas. Next's output tracing cannot see that dependency
# (node_utils.js loads it through a runtime createRequire inside try/catch), so
# it must be copied explicitly or importing pdf.mjs throws ReferenceError.
# The install has two copies (0.1.100 under pdfjs-dist, 0.1.80 hoisted for
# pdf-parse's nested pdfjs-dist); only the newer is shipped, at the hoisted path
# where upward resolution reaches it from both — it satisfies both ranges.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pdfjs-dist/node_modules/@napi-rs ./node_modules/@napi-rs

# Same blind spot for the worker: pdf.mjs spawns a "fake worker" in Node by
# importing ./pdf.worker.mjs at runtime, a path tracing never sees, so
# standalone ships pdf.mjs alone and every upload dies with
# "Setting up fake worker failed: Cannot find module ... pdf.worker.mjs".
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs ./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs
# pdf-parse v2 (receipt PDFs) bundles its own pdfjs and spawns the fake worker
# from its own dist folder, so its worker needs the same explicit copy.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pdf-parse/dist/pdf-parse/cjs/pdf.worker.mjs ./node_modules/pdf-parse/dist/pdf-parse/cjs/pdf.worker.mjs

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/',r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
