# syntax=docker/dockerfile:1
# The job image for Sink's Forgejo-style CI (.forgejo/workflows): JDK 21, the Android SDK, Bun and Node (Node runs
# JavaScript actions such as actions/checkout), git >= 2.37, curl and jq (the release step). One image for both
# workflows, so the runner needs only one label. See SHED-CI.md for building it and registering the label.
#
#   docker build -t <registry>/<owner>/sink-ci:<date> .forgejo/runner-image
#
# It's x86_64 only in practice: Google publishes aapt2 for Linux on x86_64, not arm64.

ARG NODE_VERSION=22.20.0
ARG BUN_VERSION=1.3.14

FROM node:${NODE_VERSION}-bookworm-slim AS node
FROM oven/bun:${BUN_VERSION} AS bun

FROM eclipse-temurin:21-jdk-noble

# The Android command-line tools (sdkmanager). Bump both together; the checksum is on
# https://developer.android.com/studio#command-line-tools-only.
ARG CMDLINE_TOOLS_VERSION=13114758
ARG CMDLINE_TOOLS_SHA256=7ec965280a073311c339e571cd5de778b9975026cfcbe79f2b1cdcb1e15317ee
# What android/app/build.gradle.kts compiles against (compileSdk) and the build tools AGP asks for. Anything missing
# is downloaded by AGP on every run (the container doesn't keep it), so match these when the log shows a download.
ARG ANDROID_PLATFORM=android-37
ARG ANDROID_BUILD_TOOLS=36.0.0

ENV ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    LANG=C.UTF-8
ENV PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH

# actions/checkout wants a git at least this new; Ubuntu 24.04's is 2.43.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates unzip jq xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && git --version | awk '{ split($3, v, "."); if (v[1] < 2 || (v[1] == 2 && v[2] < 37)) { print "git too old: " $3; exit 1 } }'

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && node --version && bun --version

# The SDK dir is left writable, so AGP can still fetch a component the image lacks (jobs normally run as root, but
# not always).
RUN curl -fsSLo /tmp/cmdline-tools.zip "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" \
 && echo "${CMDLINE_TOOLS_SHA256}  /tmp/cmdline-tools.zip" | sha256sum -c - \
 && mkdir -p "$ANDROID_HOME/cmdline-tools" \
 && unzip -q /tmp/cmdline-tools.zip -d /tmp \
 && mv /tmp/cmdline-tools "$ANDROID_HOME/cmdline-tools/latest" \
 && rm /tmp/cmdline-tools.zip \
 && yes | sdkmanager --licenses > /dev/null \
 && sdkmanager --install "platform-tools" "platforms;${ANDROID_PLATFORM}" "build-tools;${ANDROID_BUILD_TOOLS}" \
 && chmod -R a+rwX "$ANDROID_HOME"

# The workflows put Gradle's and Bun's caches here when the runner mounts a volume (SHED-CI.md); without one they
# fall back to a cold cache in the job's temp dir.
RUN mkdir -p /cache && chmod 1777 /cache
