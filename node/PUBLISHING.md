# Publishing `pinreap` to npm

Once published, anyone can run:

```bash
npm install pinreap
# or without installing
npx pinreap search "cyberpunk city" -n 20
npx pinreap web
```

The package is zero-dependency, pure ESM, and ships only `src/` (about 90 KB including the web UI).

## One-time setup (about 5 minutes, done by you)

1. Create an npm account at <https://www.npmjs.com/signup> and verify your email.
2. Enable two-factor authentication (npm asks for a one-time code on every publish):
   <https://www.npmjs.com/settings/YOUR_USERNAME/security>.
3. Check the name is still free (it was at the time of writing):
   <https://www.npmjs.com/package/pinreap> should 404.

## Publish

From the package folder (`node/` inside this repo, or your local `pinreap` copy):

```bash
npm login                 # opens the browser; or `npm login --auth-type=web`
npm whoami                # should print your username
npm test                  # unit + server (offline) + live tests
npm pack --dry-run        # inspect exactly which files will ship
npm publish               # enter your 2FA code when prompted
```

Then verify from any directory:

```bash
npm install pinreap
node -e "import('pinreap').then(m => console.log(Object.keys(m)))"
npx pinreap --version
```

The page <https://www.npmjs.com/package/pinreap> appears within a minute or two.

### Every later release

1. Bump `"version"` in `package.json` (semver) and update `VERSION` in `src/index.js` / `src/server.js` if needed.
2. `npm test`
3. `npm publish`

## Alternative: publish from GitHub Actions (OIDC, no token stored)

npm supports Trusted Publishing for GitHub Actions, similar to PyPI:

1. On <https://www.npmjs.com/package/pinreap/access> (after the first manual publish exists) add a
   **Trusted Publisher**: GitHub Actions, owner `4xrose`, repository `pin_reaper`, workflow `publish-npm.yml`,
   environment `npm`.
2. Create a GitHub environment named `npm` in the repo settings.
3. Create a GitHub Release tagged e.g. `node-v0.1.0` — the workflow runs `npm ci`, `npm test`, `npm publish --provenance`.
4. For the **first** publish you still need one manual `npm publish` (a trusted publisher can only be attached to a package that already exists).

## Alternative: classic automation token

1. Create a granular/automation token at <https://www.npmjs.com/settings/YOUR_USERNAME/tokens>.
2. Either:

   ```bash
   npm config set //registry.npmjs.org/:_authToken YOUR_TOKEN   # stored in ~/.npmrc
   npm publish
   ```

   or in CI store it as a secret (e.g. `NPM_TOKEN`) and pass `NODE_AUTH_TOKEN=$NPM_TOKEN` to `npm publish`.

Never commit a token. A token in `~/.npmrc` gives publish rights to every package on your account — prefer the
GitHub Actions trusted publisher or a granular token scoped to `pinreap`.

## Scoped alternative

If the unscoped name becomes unavailable, publish a scope you own:

```json
"name": "@4xrose/pinreap"
```

then `npm publish --access public`. Installing is `npm install @4xrose/pinreap`.

## Installing straight from the repo (works before npm)

```bash
npm install "github:4xrose/pin_reaper#main"     # whole repo, package lives in node/
# or from a clone:
git clone https://github.com/4xrose/pin_reaper.git
npm install -g ./pin_reaper/node
```

## Checklist before each release

- [ ] `"version"` bumped in `package.json`
- [ ] `npm test` passes (with network for the live tests)
- [ ] `npm pack --dry-run` lists only `src/`, `README.md`, `LICENSE`, `package.json`
- [ ] notes written in the GitHub Release / npm publish message
