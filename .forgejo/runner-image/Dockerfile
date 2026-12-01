# syntax=docker/dockerfile:1
# The job image for Sink's Forgejo-style CI (.forgejo/workflows): JDK 21, the Android SDK, Bun and Node (Node runs
# JavaScript actions such as actions/checkout), git >= 2.37, curl and jq (the release step). One image for both
# workflows, so the runner needs only one label. See SHED-CI.md for building it and registering the label.
#
#   docker build -t <registry>/<owner>/sink-ci:<date> .forgejo/runner-image
#
# It's x86_64 only in practice: Google publishes aapt2 for Linux on x86_64, not arm64.
#
# Every input is pinned: base images by digest (the multi-arch index; bump the tag and digest together, e.g. with
# `docker buildx imagetools inspect node:22.20.0-bookworm-slim`), downloads by SHA-256. Jobs run as the non-root user
# `ci`, and the SDK is read-only to them.
#
# No poppler-utils or tesseract: GitHub's ubuntu-latest runner has neither, so server/src/extract.test.ts skips the
# same PDF and OCR tests on both.

FROM node:22.20.0-bookworm-slim@sha256:b21fe589dfbe5cc39365d0544b9be3f1f33f55f3c86c87a76ff65a02f8f5848e AS node
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun

FROM eclipse-temurin:21-jdk-noble@sha256:ebc309f37978067412a3c572b0c1ecc9f9ac265ca995013bcbda64d115295600

# The Android command-line tools (sdkmanager). Bump both together; the checksum is on
# https://developer.android.com/studio#command-line-tools-only.
ARG CMDLINE_TOOLS_VERSION=13114758
ARG CMDLINE_TOOLS_SHA256=7ec965280a073311c339e571cd5de778b9975026cfcbe79f2b1cdcb1e15317ee
# platform-tools, from its zip rather than sdkmanager (which only installs the newest). Bump both together; the
# SHA-1 Google publishes is in https://dl.google.com/android/repository/repository2-3.xml.
ARG PLATFORM_TOOLS_VERSION=37.0.3
ARG PLATFORM_TOOLS_SHA256=214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1
# What android/app/build.gradle.kts compiles against (compileSdk) and the build tools AGP asks for. The SDK is
# read-only to jobs, so AGP can't download anything missing: the build fails naming it, and it goes here. Since
# API 37, platforms have a minor version: compileSdk = 37 is `platforms;android-37.0`.
ARG ANDROID_PLATFORM=android-37.0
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

# Owned by root and not writable by jobs: a job can't swap a tool the next job (or a release) would run.
RUN curl -fsSLo /tmp/cmdline-tools.zip "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip" \
 && echo "${CMDLINE_TOOLS_SHA256}  /tmp/cmdline-tools.zip" | sha256sum -c - \
 && mkdir -p "$ANDROID_HOME/cmdline-tools" \
 && unzip -q /tmp/cmdline-tools.zip -d /tmp \
 && mv /tmp/cmdline-tools "$ANDROID_HOME/cmdline-tools/latest" \
 && rm /tmp/cmdline-tools.zip \
 && curl -fsSLo /tmp/platform-tools.zip "https://dl.google.com/android/repository/platform-tools_r${PLATFORM_TOOLS_VERSION}-linux.zip" \
 && echo "${PLATFORM_TOOLS_SHA256}  /tmp/platform-tools.zip" | sha256sum -c - \
 && unzip -q /tmp/platform-tools.zip -d "$ANDROID_HOME" \
 && rm /tmp/platform-tools.zip \
 && yes | sdkmanager --licenses > /dev/null \
 && sdkmanager --install "platforms;${ANDROID_PLATFORM}" "build-tools;${ANDROID_BUILD_TOOLS}" \
 && sdkmanager --list_installed | grep -E "^ *platform-tools +\| +${PLATFORM_TOOLS_VERSION} " \
 && chown -R root:root "$ANDROID_HOME" \
 && chmod -R go-w "$ANDROID_HOME"

# The user jobs run as (the runner hands the workspace to the image's user). Not uid 1000: the base image's `ubuntu`
# user has that.
RUN useradd --create-home --uid 1001 --user-group --shell /bin/bash ci

# The workflows put Gradle's and Bun's caches here when the job mounts the cache volume (SHED-CI.md); a new volume
# takes this directory's owner. Without one they fall back to a cold cache in the job's temp dir.
RUN mkdir -p /cache && chown ci:ci /cache && chmod 0755 /cache

USER ci
