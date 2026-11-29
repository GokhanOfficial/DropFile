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
COPY public/ ./public/

# Expose the application port
EXPOSE 9392

# Start the Node.js static file server
CMD [ "node", "server.js" ]
