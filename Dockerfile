FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM rust:1-bookworm AS server
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
# Compile the dependencies in a layer of their own, so code changes rebuild quickly.
COPY server/Cargo.toml server/
RUN mkdir server/src && echo 'fn main() {}' > server/src/main.rs \
    && cargo build --release --locked && rm -r server/src
COPY server/src server/src
RUN touch server/src/main.rs && cargo build --release --locked

FROM debian:bookworm-slim
COPY --from=server /app/target/release/open-comms /usr/local/bin/
COPY --from=web /web/dist /web
# To check the certificates of the push services that notifications go through.
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
ENV WEB_DIR=/web
USER nobody
CMD ["open-comms"]
