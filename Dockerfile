FROM node:26.13.0-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39 AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && \
    mkdir -p /app/vendor/jspdf /app/vendor/pdf-lib /app/vendor/pdfjs && \
    cp /app/node_modules/jspdf/dist/jspdf.umd.min.js /app/vendor/jspdf/jspdf.umd.min.js && \
    cp /app/node_modules/pdf-lib/dist/pdf-lib.min.js /app/vendor/pdf-lib/pdf-lib.min.js && \
    cp /app/node_modules/pdfjs-dist/build/pdf.mjs /app/node_modules/pdfjs-dist/build/pdf.worker.mjs /app/vendor/pdfjs/ && \
    cp -r /app/node_modules/pdfjs-dist/wasm /app/node_modules/pdfjs-dist/iccs /app/node_modules/pdfjs-dist/standard_fonts /app/vendor/pdfjs/ && \
    rm -rf /app/node_modules/pdfjs-dist /app/node_modules/jspdf

FROM node:26.13.0-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/vendor ./vendor
COPY --chown=node:node package.json package-lock.json server.js worker.js ./
COPY --chown=node:node api ./api
COPY --chown=node:node public ./public

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
