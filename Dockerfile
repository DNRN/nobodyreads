# nobodyreads, self-hosted. The commands are in README.md, under "Docker".
#
# The image keeps the whole repository and the dev dependencies, because the
# scripts in package.json (site:bootstrap, post) run from source.
FROM node:26-alpine
WORKDIR /app

# Node ignores Ctrl+C and `docker stop` when it is a container's first process.
RUN apk add --no-cache tini
ENTRYPOINT ["tini", "--"]

COPY package.json package-lock.json .npmrc ./
RUN npm ci

# What stays out is in .dockerignore.
COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "dist/standalone.js"]
