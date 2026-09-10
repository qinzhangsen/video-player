# Publishing hq-video-player to npm

This document walks through every step from a clean checkout to a public release.
It assumes you have an npm account with publish rights on the `hq-video-player`
package and that your local npm CLI is logged in (`npm whoami`).

## 1. Prerequisites

| Requirement | Version | Why |
| --- | --- | --- |
| Node.js | >= 18 | Matches `engines.node` in `package.json`. |
| npm | >= 9 (ships with Node 18) | Uses `npm publish --access public`. |
| Git | any | Tags become Git tags via `npm version`. |
| 2FA on the npm account | required | `npm publish` will prompt. |

Verify your environment:

```bash
node --version       # v18.x or newer
npm --version        # 9.x or newer
npm whoami           # should print your npm username
```

## 2. First-time setup (one-off)

If this is the first release of the package on npm:

```bash
# Create the package on the npm registry.
# After this, an arbitrary release will be `npm publish --access public`.
npm publish --access public --dry-run
```

Then commit the package and lock the first version:

```bash
git tag -a v0.1.0 -m "hq-video-player 0.1.0"
git push origin v0.1.0
```

For subsequent releases the workflow below is enough.

## 3. Pre-release checklist

Run the following in order. Every command must exit `0` before continuing.

```bash
# Pull the latest main / master.
git checkout master
git pull --rebase

# Install dependencies (or refresh lockfile if needed).
npm ci

# Lint + type-check.
npm run lint
npm run typecheck

# Build the library bundle (dist/ + dist/types/).
npm run build:package

# Dry-run the publish to inspect exactly what gets uploaded.
npm run publish:dry-run
```

The dry-run output should contain a table like:

```
npm notice
npm notice 📦  hq-video-player@0.2.0
npm notice === Tarball Contents ===
npm notice 476.0kB  dist/index.js
npm notice 280.0kB  dist/index.cjs
npm notice  60.0kB  dist/style.css
npm notice  14.0kB  dist/decoder.js
npm notice  12.0kB  dist/transport.worker-*.js
npm notice  ...
npm notice === Included Files ===
npm notice README.md
npm notice PUBLISHING.md
npm notice CHANGELOG.md
npm notice LICENSE
npm notice dist/types/index.d.ts
npm notice ...
```

If `dist/` looks empty, `vite build -c vite.lib.config.ts` did not run — re-run
`npm run build:lib && npm run build:types` and inspect the result.

## 4. Cutting a release

The `package.json` exposes convenience scripts that bump the version, run
`prepublishOnly` and push to npm in one go:

```bash
# Patch release (bug fixes):  0.2.0 → 0.2.1
npm run publish:patch

# Minor release (new features, backwards-compatible):  0.2.0 → 0.3.0
npm run publish:minor

# Major release (breaking changes):  0.2.0 → 1.0.0
npm run publish:major
```

Each script does, in order:

1. `npm version <level>` — bumps `package.json`, creates a Git commit and a Git tag.
2. `npm publish --access public` — uploads the tarball and creates the dist-tag.

After a successful publish, push the Git tags:

```bash
git push origin master --follow-tags
```

## 5. Beta / RC releases

For pre-release channels use the dedicated script:

```bash
# Build first, then publish to the `beta` dist-tag without bumping the
# stable version in package.json.
npm run build:package
npm run tag:beta
```

Consumers then opt into beta builds via:

```bash
npm install hq-video-player@beta
```

To remove a beta tag (without unpublishing):

```bash
npm dist-tag rm hq-video-player beta
```

## 6. Verifying a release

After the script exits `0`, sanity-check the published package:

```bash
# Show the published metadata.
npm view hq-video-player

# Inspect the exact tarball that just shipped.
npm view hq-video-player dist.tarball

# In a clean directory, install and exercise the public API.
mkdir /tmp/hq-verify && cd /tmp/hq-verify
npm init -y
npm install hq-video-player
node -e "import('hq-video-player').then(m => console.log(Object.keys(m)))"
# Expected: ['hqVideoPlayer', 'MonitorSlot', 'ErrorCode', 'classifyError',
#            'slotIdJitterMs', 'supportsWebRtcHevc', 'createRenderPipeline',
#            'autoChoose', ...]
```

The expected top-level exports are documented in [`README.md`](./README.md#api-reference).

## 7. .npmignore policy

The `.npmignore` blocks all source, demo, build configuration and editor
metadata from the published tarball. The `package.json` `files` field whitelists
only the build output plus a small set of metadata files:

```
dist/                 # required — emitted by vite build
README.md             # npm landing page
PUBLISHING.md
CHANGELOG.md
LICENSE
```

Everything else (`src/`, `demo.html`, `vite.config.ts`, `.idea/`, `node_modules/`,
`*.tsbuildinfo`, …) is excluded by `.npmignore`.

## 8. Troubleshooting

### `npm publish` says "You do not have permission to publish"

Either the package name is taken by another user, or you are not in the
maintainers list. Confirm with:

```bash
npm owner ls hq-video-player
```

If you need to be added, ask an existing owner:

```bash
npm owner add <your-npm-username> hq-video-player
```

### The published tarball is missing `dist/`

`prepublishOnly` runs `build:package`, but if `vite` was unable to write to
`dist/` (e.g. read-only checkout, missing perms) the tarball falls back to the
existing files. Re-run the build manually and inspect:

```bash
rm -rf dist
npm run build:package
ls dist/
```

### `npm publish` complains about a duplicate version

You cannot re-upload the same version. Bump the version, even for a no-op fix:

```bash
npm version patch
npm publish --access public
```

### A 2FA prompt keeps showing

npm requires 2FA for publishing. The first publish in a session will prompt;
subsequent publishes within ~5 minutes do not. Use `--otp=123456` to skip the
prompt in CI.

### Rolling back a release

There is no `npm unpublish` without side effects. The recommended path is:

```bash
npm deprecate hq-video-player@0.2.0 "Critical bug; use 0.2.1"
npm publish --tag beta     # or cut a new patch that fixes the issue
```

Unpublishing is only allowed within 72 hours of release and is restricted for
heavily-downloaded packages.

## 9. CI integration (optional)

GitHub Actions example (sketch):

```yaml
name: publish
on:
  push:
    tags: ['v*.*.*']
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20, registry-url: 'https://registry.npmjs.org' }
      - run: npm ci
      - run: npm run lint
      - run: npm run typecheck
      - run: npm run build:package
      - run: npm publish --access public
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

Tag-driven publishes keep `master` clean and let you cut release branches
without bumping versions manually.

## 10. Quick reference

| Task | Command |
| --- | --- |
| Dry-run | `npm run publish:dry-run` |
| Patch release | `npm run publish:patch` |
| Minor release | `npm run publish:minor` |
| Major release | `npm run publish:major` |
| Pre-release (beta) | `npm run tag:beta` |
| Inspect published metadata | `npm view hq-video-player` |
| Inspect tarball | `npm view hq-video-player dist.tarball` |
| Install latest | `npm install hq-video-player` |
| Install beta | `npm install hq-video-player@beta` |
| Deprecate version | `npm deprecate hq-video-player@0.2.0 "msg"` |
| Check owners | `npm owner ls hq-video-player` |

See [`README.md`](./README.md) for the public API and architecture overview.
