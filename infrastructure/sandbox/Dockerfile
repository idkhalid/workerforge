FROM node:22-alpine

RUN addgroup -S sandbox && adduser -S sandbox -G sandbox
RUN npm install -g wrangler@4 typescript@5

WORKDIR /workspace
USER sandbox

ENTRYPOINT ["wrangler"]
CMD ["deploy", "--dry-run", "--outdir", "/tmp/wrangler-out"]
