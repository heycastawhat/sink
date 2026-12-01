# Sink CI on Shed

Sink's CI and Android release, set up to run on Shed (a Forgejo-compatible forge with a `forgejo-runner`) as the step
before Sink moves there. **GitHub is still the source of truth and GitHub Actions are unchanged:** GitHub only reads
`.github/workflows/`, and nothing in it changed. A Forgejo-style forge reads the first of `.forgejo/workflows`,
`.gitea/workflows` or `.github/workflows` that has files, so once this lands, Shed runs only the `.forgejo` copies.

`<shed>` below is Shed's host name and `<owner>` the account Sink lives under there (both kept out of this public repo).

## What's added

| File | What |
|------|------|
| `.forgejo/workflows/ci.yml` | `.github/workflows/ci.yml` for Shed: server typecheck + tests, web tests + build, extension build, Obsidian plugin. Push to main and manual runs; not pull requests yet (below). |
| `.forgejo/workflows/android.yml` | `.github/workflows/android.yml` for Shed: same versioning and triggers, unit tests + signed release APK, published through Shed's release API. Releases only once `SINK_SHED_RELEASES` is `true`. |
| `.forgejo/runner-image/Dockerfile` | The job image both workflows run in: JDK 21 (Temurin), Android cmdline-tools + platform-tools + `platforms;android-37.0` + build-tools (SDK read-only), Node 22, Bun 1.3.14, git ≥ 2.37, curl, jq; base images pinned by digest; jobs run as the non-root user `ci`. |
| `SHED-CI.md` | This file. |

How they differ from the GitHub workflows, and why:

- **Runner label `sink-ci`**, not `ubuntu-latest`: the job needs the image above, and Shed's default image
  (`node:20-bookworm`) has no JDK or SDK. No `setup-bun`, `setup-java` or `setup-gradle`: the image has them.
- **`actions/checkout`** comes from the forge's default actions mirror (data.forgejo.org), pinned to v4.2.2's commit.
  **Artifacts** use Forgejo's `upload-artifact` fork (its `v4` tag, pinned by commit), because
  `actions/upload-artifact@v4+` refuses hosts other than github.com. Every action is pinned to a full commit SHA.
- **No `concurrency:`** (Shed doesn't implement it). Exactly **one** runner may have the `sink-ci` label, with capacity
  1, so jobs run one at a time and two releases can't pick the same version. If a second one ever gets the label, the
  workflow fails loudly rather than releasing twice: a push to main that finds its version already released stops with
  an error (run it again for the next version), and a tag run that finds a draft waits up to five minutes for it.
- **Gradle under a ~6GB cap**: `org.gradle.jvmargs=-Xmx3g -XX:MaxMetaspaceSize=768m`, `org.gradle.workers.max=2`, no
  daemon, the Kotlin compiler inside Gradle's JVM (not a second JVM), test JVMs at 1GB one at a time, and `nice -n 10`.
  They're written into `GRADLE_USER_HOME` (which wins over `android/gradle.properties`, still `-Xmx4g` for laptops),
  so the app's build files are unchanged.
- **Caches without a cache server**: Gradle's home (dependencies, wrapper, build cache) and Bun's install cache live on a
  Docker volume that `android.yml`'s job mounts at `/cache` (`container: volumes:`, not the runner's global `options`,
  so other jobs don't get it by default). Without the volume the build still works from a cold cache, with a warning.
- **A release never uses the shared cache.** Any job that can mount the volume can leave an init script in
  `gradle/init.d`, swap the unpacked Gradle distribution, or plant a dependency or build-cache entry, which the next
  build would run. So a build that releases uses a cold `GRADLE_USER_HOME` and Bun cache in the job's temp dir, and it's
  the only build that gets the signing key and passwords; test builds use the warm cache and the debug key. Releases
  take longer (a cold Gradle build), which is the price. The wrapper also checks the Gradle download against
  `distributionSha256Sum` in `android/gradle/wrapper/gradle-wrapper.properties`.
- **Releases through Shed's API** (`curl` + `jq`, token from a secret) instead of `softprops/action-gh-release`: a draft
  release, then the APK as an asset, then publish, which makes the tag. A release never appears without its APK (the
  app's update check needs it), and a failure deletes the draft. Notes come from Shed's `generate-notes` endpoint.
- **The tag a release makes starts the workflow again** on Shed (GitHub doesn't do this for `GITHUB_TOKEN` pushes). That
  run sees the version is already released and stops before building. If it finds a draft instead, it waits a few
  minutes for it to be published or deleted, then fails with a message.
- **versionCode = run number + `SINK_VERSION_CODE_OFFSET`**: Shed's run numbers start again at 1, below the versionCodes
  GitHub's runs have shipped (its Android run #150 as of 2026-12-02), and Android won't update to a lower one.

Not ported (yet): `docker.yml` (GHCR image; would need Shed's container registry and multi-arch buildx) and `e2e.yml`
(Playwright needs Chromium and its system libraries, which the image doesn't have).

## Pull requests and secrets

Today Shed hands a `pull_request` run every repository and org secret and a token that can write to the repository,
and runs the workflow file from the pull request's own head. So anyone who can open a pull request can run their own
workflow with Sink's secrets. Until Shed changes that (a separate fix on Shed's side):

- `.forgejo/workflows/ci.yml` has no `pull_request:` trigger (push to main and manual runs only). That alone doesn't
  help, because the pull request brings its own workflow file, which is why:
- **Don't add the signing secrets (`SINK_KEYSTORE_*`, `SINK_KEY_*`) to Sink on Shed, nor to any org it's in, until Shed
  withholds secrets from pull-request runs and gives them a read-only token.** Until then, test with a throwaway
  keystore (below), never the production one.
- Turn the `pull_request:` trigger back on in the same change that relies on Shed's fix.

## Secrets and variables to create in Shed

Repository settings for Sink on Shed (or `PUT /api/v1/repos/<owner>/sink/actions/secrets/<NAME>` with `{"data": …}`,
and `/actions/variables/<NAME>` with `{"value": …}`).

Secrets. The signing ones get the same values as the GitHub repository secrets **only at cutover, and only once
Shed's pull-request fix above is in**; before that they hold a throwaway test keystore (see testing):

| Secret | |
|--------|---|
| `SINK_KEYSTORE_BASE64` | The release keystore, base64. The **same** keystore as GitHub's, or phones can't update. |
| `SINK_KEYSTORE_PASSWORD` | |
| `SINK_KEY_ALIAS` | |
| `SINK_KEY_PASSWORD` | |
| `SHED_RELEASE_TOKEN` | Optional. Without it the release uses the run's own token (`FORGEJO_TOKEN`, write access to this repo while the job runs), which is enough. Only needed if a protected-tag rule refuses that token. |

Variables:

| Variable | |
|----------|---|
| `SINK_SHED_RELEASES` | `true` turns releases on. Leave unset until cutover: until then a run that would release only builds a test APK. |
| `SINK_VERSION_CODE_OFFSET` | A whole number added to the run number for versionCode. Must be above GitHub's last Android run number at cutover; `1000` is comfortably above today's 150. A release refuses to run without it. |
| `SINK_SIGNING_CERT_SHA256` | The SHA-256 of the certificate releases must be signed with (colons and case don't matter). A release refuses to run without it and won't publish an APK signed by anything else. For Sink, take it from a current GitHub release's APK: `apksigner verify --print-certs sink-<version>.apk` (the "Signer #1 certificate SHA-256 digest" line). In a scratch repo, the throwaway keystore's: `keytool -list -v -keystore test.jks`. Not a secret. |

## Runner set-up

Builds must run one at a time, capped at about 6GB, at low priority. All of this is runner configuration, not
workflow, so it also covers other repos' jobs on the same runner.

1. Build the image (on an x86_64 machine; Google ships aapt2 for x86_64 Linux only) and push it somewhere the runner
   host's Docker can pull from, e.g. Shed's container registry:

   ```sh
   docker build -t <shed>/<owner>/sink-ci:2026-12-02 .forgejo/runner-image
   docker push <shed>/<owner>/sink-ci:2026-12-02
   ```

   If the package is private, `docker login <shed>` on the runner host first. Or build it on the runner host itself
   and refer to it by its local name with `force_pull: false`. Bump the date tag when the image changes, rather than
   reusing a tag. Bump `ANDROID_BUILD_TOOLS` / `ANDROID_PLATFORM` when a build fails because AGP wants an SDK part the
   image lacks (the SDK is read-only to jobs, so AGP can't fetch it).

2. In the runner's `config.yaml`:

   ```yaml
   runner:
     capacity: 1                     # one job at a time, across all repos
     labels:                         # keep the existing ones, add sink-ci
       - "docker:docker://node:20-bookworm"
       - "ubuntu-latest:docker://node:20-bookworm"
       - "sink-ci:docker://<shed>/<owner>/sink-ci:2026-12-02"
   container:
     # ~6GB with no swap beyond it and a quarter of the default CPU weight, for every job.
     options: "--memory=6g --memory-swap=6g --cpu-shares=256"
     # Lets a job mount the cache volume (android.yml asks for it with `container: volumes:`). The list is
     # runner-wide: any workflow on this runner may ask for it too, which is why releases don't use it.
     valid_volumes:
       - sink-ci-cache
     force_pull: false
   ```

   Restart the runner so it declares the new label (Shed updates a runner's labels when it reconnects). Give `sink-ci`
   to this one runner only (see "No `concurrency:`" above). Add `--cpus=2` to `options` if the host still feels busy
   during a build.

3. The cache volume grows with Gradle's caches; Gradle prunes entries unused for 30 days. To start clean:
   `docker volume rm sink-ci-cache` while no job is running.

   The image runs jobs as the non-root user `ci` (uid 1001), and the runner hands the job's workspace to that user. A
   `sink-ci-cache` volume made by an older image that ran as root is owned by root, so the job can't write to it (it
   falls back to a cold cache with a warning): remove it as above and the next job makes it again, owned by `ci`.

Only `android.yml`'s job mounts `/cache`, but any workflow on this runner could ask for it (`valid_volumes` is
runner-wide), so treat its contents as untrusted: test builds could be tampered with through it, releases can't. A
test build with the warm cache still has the step environment every job gets, including `ACTIONS_RUNTIME_TOKEN` (the
artifact upload token; on a server that doesn't send a separate one it's the job's own repository token), so keep the
runner to repos and people you trust (true today: it's a one-person forge).

## Testing on a non-main branch

Nothing here can release while `SINK_SHED_RELEASES` is unset, so testing on Sink's Shed repo is safe.

1. Set up the runner and `SINK_VERSION_CODE_OFFSET` (above). No signing secrets on Sink's Shed repo yet (see
   "Pull requests and secrets").
2. Get the `shed-ci` branch onto Shed (the GitHub sync brings it over).
3. Run each workflow by hand on that branch, from the repo's Actions page or:

   ```sh
   curl -X POST -H "Authorization: token $SHED_TOKEN" -H 'Content-Type: application/json' \
     https://<shed>/api/v1/repos/<owner>/sink/actions/workflows/ci.yml/dispatches -d '{"ref": "shed-ci"}'
   # and the same for android.yml
   ```

   Check: `ci.yml` passes; `android.yml` passes, its log shows the cache on `/cache` (no "No /cache volume" warning),
   and its `sink-apk` artifact downloads. (It's signed with the debug key, so it won't install over the release app;
   try it on a spare device if you want to.) A second Android run should be clearly faster (warm cache) and the job's
   peak memory under 6GB (`docker stats` on the runner host).
4. To test publishing without touching Sink's releases, use a **private scratch repo** on Shed (e.g.
   `<owner>/sink-ci-test`). Its signing secrets are **a throwaway test keystore**, never the production one: make it
   with `keytool -genkeypair -keystore test.jks -alias test -keyalg RSA -validity 365`, keep it out of every repo, and
   set `SINK_SIGNING_CERT_SHA256` to its certificate's SHA-256 (`keytool -list -v -keystore test.jks`). Also
   `SINK_VERSION_CODE_OFFSET=1000`, and no `SHED_RELEASE_TOKEN`, so the run's own token is what's tested.

   1. With `SINK_SHED_RELEASES` still unset, `git push <scratch> shed-ci:main` (no tags). That run only builds a test
      APK (the "Releases on Shed are off" notice).
   2. Set `SINK_SHED_RELEASES=true` and push a tag on that commit: `git push <scratch> shed-ci:refs/tags/v0.0.1`.
      Check: a release `v0.0.1` with `sink-0.0.1.apk`; the log says "Releasing: cold Gradle and Bun caches" and
      "Signed by" the throwaway certificate. (The tag already existed, so this run made no tag and nothing reran.)
   3. **The push-to-main path** (what every release after cutover takes): commit a harmless change under `android/`
      (e.g. a blank line at the end of `android/gradle.properties`) and push it to the scratch repo's main. Check:
      - the Version step logs `Version 0.0.2, versionCode <run number + 1000>, release=true` (next patch after v0.0.1);
      - a release `v0.0.2` with `sink-0.0.2.apk`, and the tag `v0.0.2` on that commit, made when the run's own token
        published the release (proves a protected-tag rule doesn't stop it; otherwise see `SHED_RELEASE_TOKEN`);
      - its notes came from `generate-notes` for a new tag (they list the change since v0.0.1, not empty);
      - the run the new tag started stopped at "v0.0.2 is already released; nothing to do" without building;
      - the APK's versionCode matches the log (`aapt2 dump badging sink-0.0.2.apk | grep versionCode`), and it
        installs over `sink-0.0.1.apk` (same throwaway key, higher versionCode).
   4. A wrong key is refused: set `SINK_SIGNING_CERT_SHA256` to any other value, push another change under
      `android/`, and check the run fails at "Check the signing certificate" with no `v0.0.3` release or draft left.
   5. Delete the scratch repo and the throwaway keystore.

Don't turn on CI for pulled commits (the sync's `run_ci`) while GitHub is the source of truth: Shed would then build
every Android change GitHub already builds.

## Cutover

Two rules: **only one forge releases at a time** (two would pick the same version numbers, and once the sync pushes,
Shed never pulls GitHub's tags back), and **phones never depend on Shed before it has proven itself** (the app asks
both and takes the newer release, `Updates.kt`). A short window with no releaser is fine.

Before starting: the tests above pass, and Shed withholds secrets from pull-request runs and gives them a read-only
token ("Pull requests and secrets"). Only then add Sink's real signing secrets to Shed.

1. Note GitHub's last Android run number; set `SINK_VERSION_CODE_OFFSET` above it. Set `SINK_SIGNING_CERT_SHA256` to
   the certificate of a current GitHub release's APK (see the variables table) and add the production signing secrets.
2. Make Sink's repo and releases on Shed public, so phones (and Obtainium) can read them signed out. Check:
   `curl https://<shed>/api/v1/repos/<owner>/sink/releases/latest` works without a token (404 is fine until step 3).
3. Copy the latest GitHub release (tag and APK) to Shed, and check that URL now answers with it and its APK downloads
   signed out.
4. **The transition build.** In `android/app/src/main/java/nz/joshp/sink/data/Updates.kt`, set `SHED_LATEST` to the
   URL from step 2 (a public endpoint the app ships, so it may be in tracked code; see `AGENTS.md`), and release it
   **from GitHub** as usual. It asks GitHub and Shed and takes the newer, so it keeps following GitHub until Shed
   releases. Wait until your phones have it.
5. **Stop GitHub releasing:** disable GitHub Actions for Sink (repo settings → Actions), so nothing on GitHub releases
   again, including pushes mirrored from Shed later. GitHub's existing releases stay for phones on older builds. From
   here until step 9, nothing releases: don't push app changes.
6. Copy every GitHub release made since step 3 to Shed (at least the transition build), so Shed's latest is never
   older than what phones have.
7. Run the pull sync one last time and check Shed has all of GitHub's tags (`git ls-remote --tags` on both); the next
   version is computed from them. Then switch Sink's sync on Shed to **push** (`docs/SYNC.md` in Shed), so Shed is the
   source of truth and GitHub a copy.
8. Set `SINK_SHED_RELEASES=true`.
9. Push a change under `android/` to main on Shed and check: one release, with its APK, the next version after
   GitHub's last and a versionCode above GitHub's last; the certificate check passed; the tag's own run stops at
   "already released"; a phone on the transition build sees the update; GitHub got the new commit and tag but ran
   nothing.
10. Update `README.md`'s download link and Obtainium instructions (they point at GitHub releases), and `AGENTS.md`'s
    notes on the workflows (`gh workflow run android.yml`).
11. Later: port `docker.yml` and `e2e.yml`, or drop them. GitHub can stay in the app's update check (its releases
    have stopped, so it's never the newer one) until a build that drops it is worth making.

The way back, until step 9 passes: unset `SINK_SHED_RELEASES`, switch the sync back to pull once GitHub has every tag
Shed made, then re-enable GitHub Actions. Phones on the transition build follow whichever forge has the newer release.

## Not verified without a real runner

Checked locally only:

- The image builds with podman on arm64 (every checksum, the SDK package names, platform-tools recognised by
  sdkmanager, the `ci` user, a read-only SDK, a fresh cache volume writable by `ci`). Not built on x86_64.
- The workflow's shell steps (version and versionCode, the cold release cache, init-script cleanup, signing key,
  certificate check, draft/APK/publish, the tag run stopping, the draft wait, failures) ran as `ci` inside that image
  against a mock of Shed's release API, with Sink's real GitHub release APK re-signed by a throwaway key.
- The app's update check (`UpdatesTest`) compiled and ran with a standalone Kotlin compiler, not Gradle.

Not verified until a real run:

- The build-tools version AGP 9.4 wants, and that AGP never needs to write into the (now read-only) SDK.
- Shed's runner: `container: volumes:` without an image (the runner's source says it uses the label's image), the
  workspace handed to the non-root user, `actions/checkout` and the pinned `upload-artifact` commit resolving through
  the actions mirror, and the artifact upload against Shed's artifact service.
- `--memory` and `--cpu-shares` in `container.options`, the build fitting in 6GB, and a cold release build fitting in
  the job's 60 minutes.
- The Gradle settings taking effect, and an APK built there signing, passing the certificate check and installing.
- `${{ vars.* }}`, `secrets.A || secrets.B` and `cond && secrets.X || ''` evaluating on Shed as on GitHub.
- Shed's real release API: `generate-notes`, publishing a draft making the tag with the run's own token, and that tag
  starting a run (all mocked here).
