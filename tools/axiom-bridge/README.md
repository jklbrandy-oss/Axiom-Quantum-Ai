# Axiom.trade "Migrated" bridge (operator-side, optional)

Replaces the manual copy/paste of Axiom.trade's Pulse **Migrated** column. It runs
on the **operator machine only** - it is outside the npm workspaces, is not
referenced by `render.yaml`, and no server file imports it. The Render runtime
never installs or runs Playwright.

```
tools/axiom-bridge/          # this folder
  bridge.mjs                 # Chromium -> mint list -> POST /api/new-listings/manual
  package.json               # own dependency (playwright), own lockfile
  .profile/                  # persistent Chromium session (gitignored, never commit)
```

## Why it exists

`axiom.trade/pulse` answers HTTP 403 with a Cloudflare managed challenge to
non-browser clients, and `api.axiom.trade` answers HTTP 425 on every path (with
or without our token). So the server cannot read the migrated list itself. This
tool uses a real browser with a profile the operator controls - the challenge is
solved by a human, once - and then only copies text out of the page.

**The bridge never bypasses, solves or scripts around a Cloudflare challenge.**
If a challenge shows up, the cycle is skipped (headless) or the window waits for
the operator to solve it by hand (visible window).

## Setup (once)

```powershell
cd tools\axiom-bridge
npm install
npm run install-browser        # downloads Chromium (~150 MB)
$env:AXIOM_BRIDGE_HEADLESS='false'; npm start   # first run: solve the challenge in the window
```

The session is stored in `.profile/`, so later runs can be headless.

## Use

```powershell
npm run dry                    # extract + print the mints, POST nothing
npm start                      # loop: post the mint list every 45s
```

Environment variables:

| variable | default | meaning |
| --- | --- | --- |
| `AXIOM_BRIDGE_URL` | `http://127.0.0.1:4183` | AXIOM server base url |
| `AXIOM_BRIDGE_SOURCE_URL` | `https://axiom.trade/pulse` | page that shows the Migrated list |
| `AXIOM_BRIDGE_INTERVAL_MS` | `45000` | poll cadence (min 15000) |
| `AXIOM_BRIDGE_SETTLE_MS` | `2500` | wait after clicking the Migrated tab |
| `AXIOM_BRIDGE_CHALLENGE_WAIT_MS` | `120000` | how long a visible window waits for a manual solve |
| `AXIOM_BRIDGE_MAX_MINTS` | `100` | mints per POST (server cap is 100 per paste) |
| `AXIOM_BRIDGE_HEADLESS` | `true` | set `false` to see the window |
| `AXIOM_BRIDGE_PROFILE_DIR` | `./.profile` | persistent Chromium profile |

## What the server does with the POST

`POST /api/new-listings/manual { "text": "<mints>" }` is the exact same endpoint
as a manual paste:

1. every token is validated as a base58 Solana mint (junk is reported, never invented),
2. each mint is resolved with DexScreener (`mint -> pair`) + Solana RPC,
3. a coin with no real, liquid pair yet is **queued** and retried with backoff for
   15 minutes by the desk tick (a freshly migrated coin is indexed late),
4. entries are decided automatically: on-chain risk gate (FAIL **or** UNKNOWN =
   skip) followed by the DeepSeek review - no approval step, paper only.

## Limits / costs

- ~150 MB dev dependency (Playwright + Chromium) on the operator machine.
- The DOM of axiom.trade can change: the mint extraction is row/link based and
  best-effort. Always confirm with `npm run dry` after an Axiom UI update.
- It must be running on the operator machine; there is nothing to deploy.
