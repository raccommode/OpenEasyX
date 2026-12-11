FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY server ./server
COPY plugins ./plugins
COPY packages ./packages
RUN npm run build

# FFmpeg's HLS demuxer does not forward HTTP reconnect options to its segment
# requests. Build the capture binaries with those options passed through.
FROM debian:bookworm-slim AS hls-ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends build-essential libssl-dev nasm patch pkg-config xz-utils zlib1g-dev
WORKDIR /build
ADD --checksum=sha256:464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz ffmpeg.tar.xz
COPY scripts/ffmpeg/hls-reconnect.patch .
RUN tar -xf ffmpeg.tar.xz --strip-components=1 && patch -p1 < hls-reconnect.patch \
    && ./configure --disable-doc --disable-debug --disable-autodetect --enable-openssl --enable-zlib --enable-version3 \
        --disable-encoders --disable-devices --disable-filters --disable-decoders \
        --enable-decoder=h264,hevc,av1,vp9,aac,mp3,opus,ac3,eac3,mpeg2video \
    && make -j"$(nproc)" ffmpeg ffprobe

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=3210 EASYX_DATA_DIR=/data EASYX_MEDIA_DIR=/media EASYX_EXTERNAL_PLUGINS_DIR=/plugins
ENV PATH=/opt/easyx/bin:/opt/ofscraper/bin:$PATH
WORKDIR /app
# ofscraper 3.14.7 pins idna==3.7 and lxml~=5.1, which have known CVEs
# (CVE-2026-45409, CVE-2026-41066); the fixed versions are installed over them.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium ffmpeg libimage-exiftool-perl novnc openbox python3 python3-venv python3-dev tini websockify x11vnc xvfb gcc g++ \
    && python3 -m venv /opt/easyx \
    && /opt/easyx/bin/pip install --no-cache-dir --upgrade pip "yt-dlp[default,curl-cffi]" gallery-dl \
    && python3 -m venv /opt/ofscraper \
    && /opt/ofscraper/bin/pip install --no-cache-dir --upgrade pip "ofscraper==3.14.7" \
    && /opt/ofscraper/bin/pip install --no-cache-dir "idna==3.20" "lxml==6.1.3" \
    && apt-get purge -y --auto-remove python3-dev gcc g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=hls-ffmpeg /build/ffmpeg /build/ffprobe /opt/hls-ffmpeg/
ENV EASYX_HLS_FFMPEG_DIR=/opt/hls-ffmpeg
COPY --from=build /app/server ./server
COPY --from=build /app/plugins ./plugins
COPY --from=build /app/packages ./packages
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
COPY scripts/easyx-ofscraper-download.mjs /usr/local/bin/easyx-ofscraper-download
COPY scripts/easyx-ofscraper-auth-test.py /usr/local/bin/easyx-ofscraper-auth-test
COPY scripts/easyx-browser-fetch.py /usr/local/bin/easyx-browser-fetch
COPY scripts/easyx-x-scrape.py /usr/local/bin/easyx-x-scrape
RUN chmod 0755 /app/docker-entrypoint.sh /usr/local/bin/easyx-ofscraper-download /usr/local/bin/easyx-ofscraper-auth-test /usr/local/bin/easyx-browser-fetch /usr/local/bin/easyx-x-scrape && mkdir -p /data /media /plugins
# Release metadata must not invalidate dependency installation layers.
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}
EXPOSE 3210
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["npm", "start"]
