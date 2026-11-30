FROM jrottenberg/ffmpeg:6.1-nvidia

RUN apt-get update && apt-get install -y \
    curl \
    gnupg \
    && curl -sL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y nodejs \
    && curl -sS https://dl.yarnpkg.com/debian/pubkey.gpg | apt-key add - \
    && echo "deb https://dl.yarnpkg.com/debian/ stable main" | tee /etc/apt/sources.list.d/yarn.list \
    && apt-get update && apt-get install -y yarn \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json yarn.lock ./
COPY backend/package.json backend/tsconfig.json backend/tsconfig.build.json ./backend/
COPY backend/prisma/ ./backend/prisma/
COPY web/package.json web/tsconfig.json ./web/

RUN yarn --frozen-lockfile

COPY backend/src/ ./backend/src/
COPY web/src/ ./web/src/
COPY web/static/ ./web/static/
COPY web/postcss.config.cjs web/svelte.config.js web/vite.config.js web/tailwind.config.cjs ./web/

COPY scripts/ ./scripts/

# Compile the backend ahead of time: running it through ts-node keeps the
# TypeScript compiler (and every type it checked) resident, ~1.5 GiB at idle.
RUN yarn backend prisma generate && yarn backend build && yarn web build

EXPOSE 3000
EXPOSE ${PORT}

ENTRYPOINT ["/usr/bin/env"]
CMD ["bash", "scripts/start.sh"]
