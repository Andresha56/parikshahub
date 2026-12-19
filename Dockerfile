FROM node:22-slim
WORKDIR /app
# Docker CLI, used only by the scenario runner to stop/start containers in chaos scenarios.
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npx tsc --noEmit -p .
# One image for every service, worker, simulator and the test runner; the command picks the entry point.
# Running through tsx keeps image and source identical (no separate build output to drift).
ENV NODE_ENV=production
CMD ["node", "--import", "tsx", "src/services/applicant/main.ts"]
