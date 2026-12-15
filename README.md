# AI usage widget feed

A tiny GitHub Actions job that checks your AI plan limits every 10 minutes and publishes **only the % left and reset times** to a secret gist. A phone Home screen widget (or anything else) reads that gist. No laptop or server needs to stay on.

Plans it reads today:

| Plan | What you see | How it's read |
| --- | --- | --- |
| Claude (Pro / Max) | 5-hour and weekly limits, plus any per-model weekly cap | Claude Agent SDK, with a long-lived token from `claude setup-token` |
| Grok Build (Cursor backend) | Monthly usage, auto models, other models | Cursor's dashboard API, with a user API key |
| Antigravity (Google sign-in) | Gemini and Claude/GPT 5-hour and weekly quotas | Google's official `agy usage --json` command, with your saved login file |

## How your secrets stay safe

- Every token is an **Actions secret**. Nothing secret lives in the code or the repo.
- GitHub masks secrets in logs, and forks and pull requests never receive them.
- The script swallows all output from the tools it runs and only logs lines like `Claude: ok`.
- The gist holds no email, account id, plan name or token. Only numbers and times. Here's the [format](docs/sample-usage.json).
- A secret gist is unlisted, not private: anyone who has its link can read those percentages. Nobody can find it without the link.

## Setup (about 10 minutes)

1. **Fork this repo**, or copy it into a new repo of your own. Keep it **public**: public repos get Actions minutes free, and a 10-minute schedule needs about 4,300 runs a month, which is far more than a private repo's free minutes.
2. **Make the gist.** Go to [gist.github.com](https://gist.github.com), name a file `usage.json`, put `{}` in it, and choose **Create secret gist**. The long code at the end of its address is your gist ID.
3. **Make a gist-only token.** GitHub → Settings → Developer settings → Personal access tokens → **Tokens (classic)** → Generate new token. Tick only **gist**. This token can't touch your repos.
4. **Add the secrets** in your repo: Settings → Secrets and variables → Actions → **New repository secret**. Add the ones you use:

   | Secret | Where it comes from |
   | --- | --- |
   | `CLAUDE_CODE_OAUTH_TOKEN` | Run `claude setup-token` in a terminal on any computer where Claude Code is signed in, and copy the token it prints. |
   | `CURSOR_API_KEY` | Your Grok Build / Cursor account dashboard → API keys → create a user API key. |
   | `ANTIGRAVITY_LOGIN` | The whole contents of your Antigravity login file, named `antigravity-oauth-token` (see below). |
   | `GIST_TOKEN` | The gist-only token from step 3. |
   | `GIST_ID` | The gist ID from step 2. |

   Leave out any plan you don't have. It just shows as off.
5. **Start it.** Open the **Actions** tab, enable workflows if GitHub asks, pick **Read usage limits** and press **Run workflow**. After it finishes, your gist shows the numbers.
6. **Point your widget at the gist**: `https://gist.githubusercontent.com/<your-github-name>/<gist-id>/raw/usage.json`

### Finding the Antigravity login file

Sign in to Antigravity with Google first (the `agy` CLI, or an app that runs it). Then look for a file named `antigravity-oauth-token`:

- **Windows (PowerShell):**
  ```powershell
  Get-ChildItem -Path $HOME -Recurse -Filter "antigravity-oauth-token" -ErrorAction SilentlyContinue | Select-Object FullName
  ```
  Then copy one to your clipboard with `Get-Content "<that path>" -Raw | Set-Clipboard` and paste it into the secret.
- **Mac / Linux:** usually `~/.gemini/antigravity-cli/antigravity-oauth-token`. Copy it with `pbcopy < <path>` (Mac) or open it and copy everything.

If agy stores its login in your system keychain instead of a file, sign in again with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` set so it writes the file.

## Good to know

- **Antigravity in the cloud is the shakiest part.** It reuses your Google login from a GitHub runner, and Google may ask you to sign in again. When that happens the widget marks Antigravity as old or needing sign-in, and the other plans keep working.
- **Claude's long-lived token** may not be allowed to read `/usage`. If so, the script sends one tiny Haiku message per run and reads the limit numbers that come back with it. That uses a sliver of your 5-hour limit. Add a repo **variable** (Settings → Secrets and variables → Actions → Variables) named `CLAUDE_ALLOW_PING` with the value `0` if you'd rather it didn't.
- If a plan can't be read on a run, its last good numbers stay in the gist marked `stale`, so the widget isn't blank.
- GitHub sometimes starts scheduled runs late when it's busy. The gist's `checkedAt` says when the numbers were read.
- GitHub pauses scheduled workflows in public repos after 60 days with no activity. The workflow re-enables itself once a week to prevent that. If it ever stops, open the Actions tab and enable it.

## Gist format

```json
{
  "version": 1,
  "checkedAt": "ISO time of this run",
  "providers": [
    {
      "id": "claude",
      "name": "Claude",
      "status": "ok | stale | error | off",
      "checkedAt": "ISO time these numbers were read",
      "problem": "only when not ok: not_set_up | sign_in_expired | no_limits | timeout | bad_response | not_installed | failed",
      "windows": [{ "label": "5-hour", "left": 62, "resetsAt": "ISO time or null" }]
    }
  ]
}
```

`left` is the percent of the limit you have left, 0 to 100.

## Run it on your own computer

```bash
npm ci
DRY_RUN=1 CURSOR_API_KEY=... node src/read-usage.mjs   # writes usage.json locally, gist untouched
```

## License

MIT
