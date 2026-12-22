# syntax=docker/dockerfile:1

# kazamap-render: worker that renders raster tiles.
# The prebuilt MapLibre Native core is built on Ubuntu 24.04, so the base is 24.04 too (it does not run on the tile-server bookworm base).
#   docker build -t kazamap-render render/

# ---- builder ----
FROM ubuntu:24.04 AS builder
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl build-essential pkg-config cmake libssl-dev \
      libgl1-mesa-dev libegl1-mesa-dev \
      libcurl4-openssl-dev libuv1-dev zlib1g-dev libicu-dev libpng-dev libjpeg-turbo8-dev libwebp-dev \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
# The MapLibre Native core is not built from source; the prebuilt release (EGL) is used. Keep the version in line with
# package.metadata.mln.release in the maplibre_native Cargo.toml. The crate downloader once left a broken library after an interrupted
# download without noticing, so curl fetches it here, the sha256 is verified, and the path is passed with MLN_CORE_LIBRARY_PATH.
# On a slow line the connection can drop partway, which curl --retry does not cover, so fetch() resumes from where it stopped.
ARG MLN_CORE=core-a33d3f00fb9dbf9117ce18edd799aa0ca5bcce5b
ARG MLN_SHA256_ARM64=daaafa30f6b59d2fa0dff4355ca9717739657d3c2449b95c1f7c7f133413d631
ARG MLN_SHA256_X64=165b7eeebe855a864e06e0899cad8f305bce45ef09e4242ceb3f8c796454ab63
ARG MLN_SHA256_HEADERS=7ffbb2332ee98cda0c6a74552edcb0428004d75da3595c30682c2ac7dac65791
RUN set -eu; mkdir -p /mln; cd /mln; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in arm64) a=arm64; sum="$MLN_SHA256_ARM64";; amd64) a=x64; sum="$MLN_SHA256_X64";; *) echo "unsupported: $arch"; exit 1;; esac; \
    base="https://github.com/maplibre/maplibre-native/releases/download/$MLN_CORE"; \
    fetch() { for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsSL -C - -o "$1" "$2" && return 0; sleep 3; done; return 1; }; \
    fetch libmaplibre-native-core.a "$base/libmaplibre-native-core-amalgam-linux-$a-opengl.a"; \
    fetch headers.tar.gz "$base/maplibre-native-headers.tar.gz"; \
    echo "$sum  libmaplibre-native-core.a" | sha256sum -c -; \
    echo "$MLN_SHA256_HEADERS  headers.tar.gz" | sha256sum -c -
ENV PATH=/root/.cargo/bin:$PATH MLN_PRECOMPILE=1 MLN_CORE_LIBRARY_PATH=/mln/libmaplibre-native-core.a MLN_CORE_LIBRARY_HEADERS_PATH=/mln/headers.tar.gz
WORKDIR /build
# Build dependencies first so the layer cache works (fetching the core is about 360 MB).
COPY Cargo.toml Cargo.lock* ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release && rm -rf src
COPY src src
RUN touch src/main.rs && cargo build --release

# ---- runtime ----
FROM ubuntu:24.04
# Software rendering with EGL + Mesa (no GPU). X (Xvfb) is not needed.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates libegl1 libgles2 libgl1 libgl1-mesa-dri \
      libcurl4t64 libuv1t64 libicu74 libpng16-16t64 libjpeg-turbo8 libwebp7 \
    && rm -rf /var/lib/apt/lists/*
# Initialize EGL without X (without this eglInitialize() fails). The Mesa shader cache goes to /tmp because the HOME of nobody is not writable.
ENV EGL_PLATFORM=surfaceless XDG_CACHE_HOME=/tmp/.cache
COPY --from=builder /build/target/release/kazamap-render /usr/local/bin/kazamap-render
USER nobody
EXPOSE 3040
CMD ["kazamap-render"]
