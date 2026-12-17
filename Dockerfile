FROM node:26-alpine

# Upgrade Alpine system packages (zlib, openssl, musl, etc.) to patched versions
RUN apk upgrade --no-cache

# Set the working directory inside the container
WORKDIR /usr/src/app

# Copy package manifests first for better layer caching
COPY package.json ./
COPY package-lock.json ./

# Install production dependencies
RUN npm ci --omit=dev

# Copy the server configuration and the static public assets
COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

RUN mkdir -p /usr/src/app/data && chown -R node:node /usr/src/app
USER node

# Expose the application port
EXPOSE 9392

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 9392) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Start the Node.js static file server
CMD [ "node", "server.js" ]
