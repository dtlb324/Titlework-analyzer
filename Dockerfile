FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && \
    mkdir -p /app/vendor/jspdf /app/vendor/pdf-lib /app/vendor/pdfjs && \
    cp /app/node_modules/jspdf/dist/jspdf.umd.min.js /app/vendor/jspdf/jspdf.umd.min.js && \
    cp /app/node_modules/pdf-lib/dist/pdf-lib.min.js /app/vendor/pdf-lib/pdf-lib.min.js && \
    cp /app/node_modules/pdfjs-dist/build/pdf.mjs /app/node_modules/pdfjs-dist/build/pdf.worker.mjs /app/vendor/pdfjs/ && \
    cp -r /app/node_modules/pdfjs-dist/wasm /app/node_modules/pdfjs-dist/iccs /app/node_modules/pdfjs-dist/standard_fonts /app/vendor/pdfjs/ && \
    rm -rf /app/node_modules/pdfjs-dist /app/node_modules/jspdf

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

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
