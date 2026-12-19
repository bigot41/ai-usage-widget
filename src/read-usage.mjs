#!/usr/bin/env node
// Reads plan usage limits for Claude, Grok Build (Cursor) and Antigravity, then writes
// ONLY "% left" and reset times to a GitHub gist that a phone widget reads.
//
// Safety rules this script keeps, because the repo and its Actions logs can be public:
//  - Tokens come from environment variables (GitHub Actions secrets) and are never printed.
//  - Child processes get their output swallowed, so nothing they say reaches the log.
//  - Errors are reduced to a short fixed code before anything is logged or published.
//  - The gist holds no email, account id, plan name or token. Only numbers and times.

import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const env = process.env;
const GIST_FILE = env.GIST_FILENAME?.trim() || "usage.json";
const DRY_RUN = env.DRY_RUN === "1";
const STEP_TIMEOUT_MS = 60_000;

// ---------- small helpers ----------

class Fail extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Only these short codes ever leave a reader, so no raw error text can leak a secret. */
const SAFE_CODES = new Set([
  "not_set_up",
  "sign_in_expired",
  "no_limits",
  "timeout",
  "bad_response",
  "not_installed",
  "failed",
]);
const safeCode = (e) => (e instanceof Fail && SAFE_CODES.has(e.code) ? e.code : "failed");

const clamp = (n) => Math.max(0, Math.min(100, n));
const leftFromUsedPercent = (used) =>
  typeof used === "number" && Number.isFinite(used) ? Math.round(clamp(100 - used)) : null;
const leftFromFraction = (fraction) =>
  typeof fraction === "number" && Number.isFinite(fraction)
    ? Math.round(clamp(fraction * 100))
    : null;

/** Accepts ISO text, epoch seconds or epoch ms (number or numeric text). Epoch 0 means "not started". */
function toIso(value) {
  if (value === null || value === undefined || value === "") return null;
  let ms;
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    ms = n < 1e12 ? n * 1000 : n;
  } else {
    ms = Date.parse(String(value));
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function withTimeout(promise, ms = STEP_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Fail("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function postJson(url, { bearer, headers = {}, body = {} }) {
  const res = await withTimeout(
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    20_000,
  );
  if (res.status === 401 || res.status === 403) throw new Fail("sign_in_expired");
  if (!res.ok) throw new Fail("bad_response");
  try {
    return await res.json();
  } catch {
    throw new Fail("bad_response");
  }
}

/** Runs a command with its output captured in memory only. Nothing is echoed. */
function run(cmd, args, { cwd, env: childEnv, timeoutMs = STEP_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      reject(new Fail("not_installed"));
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      if (stdout.length < 512 * 1024) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 32 * 1024) stderr += d;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Fail("timeout"));
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Fail("not_installed"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ---------- Claude (Pro / Max plan) ----------

function claudeWindowsFromUsage(rateLimits) {
  const windows = [];
  if (!rateLimits || typeof rateLimits !== "object") return windows;
  const named = [
    ["five_hour", "5-hour"],
    ["seven_day", "Weekly"],
  ];
  for (const [key, label] of named) {
    const w = rateLimits[key];
    if (!w) continue;
    const used = w.utilization_precise ?? w.utilization;
    const left = leftFromUsedPercent(used);
    if (left === null) continue;
    windows.push({ label, left, resetsAt: toIso(w.resets_at) });
  }
  // Per-model weekly limits, such as an Opus-only weekly cap.
  if (Array.isArray(rateLimits.model_scoped)) {
    for (const m of rateLimits.model_scoped) {
      const left = leftFromUsedPercent(m?.utilization);
      const name = typeof m?.display_name === "string" ? m.display_name.trim().slice(0, 24) : "";
      if (left === null || !name) continue;
      windows.push({ label: `Weekly ${name}`, left, resetsAt: toIso(m.resets_at) });
    }
  }
  return windows;
}

/** Pulls windows out of the SDK's rate_limit_event (utilization there is a 0-1 fraction). */
function claudeWindowsFromEvents(events) {
  const labels = { five_hour: "5-hour", seven_day: "Weekly" };
  const found = new Map();
  const take = (type, utilization, resetsAt) => {
    const label = labels[type];
    if (!label || typeof utilization !== "number") return;
    found.set(label, {
      label,
      left: Math.round(clamp((1 - utilization) * 100)),
      resetsAt: toIso(resetsAt),
    });
  };
  for (const info of events) {
    take(info.rateLimitType, info.utilization, info.resetsAt);
    // Newer CLIs also report every window at once.
    for (const [key, value] of Object.entries(info)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [type, w] of Object.entries(value)) {
          if (w && typeof w === "object") take(type, w.utilization, w.resetsAt ?? w.resets_at);
        }
        if (key in labels) take(key, value.utilization, value.resetsAt ?? value.resets_at);
      }
    }
  }
  return [...found.values()];
}

function claudeChildEnv(token, home) {
  return {
    PATH: env.PATH ?? "",
    HOME: home,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

async function readClaude() {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (!token) throw new Fail("not_set_up");
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const home = await mkdtemp(join(tmpdir(), "claude-usage-"));
  try {
    // 1) Ask for the same numbers /usage shows. No prompt is ever sent, so this uses no quota.
    const abort = new AbortController();
    const q = query({
      prompt: (async function* () {
        await new Promise((resolve) => abort.signal.addEventListener("abort", resolve));
      })(),
      options: {
        cwd: home,
        abortController: abort,
        env: claudeChildEnv(token, home),
        settingSources: [],
        persistSession: false,
        stderr: () => {},
      },
    });
    let windows = [];
    try {
      await withTimeout(q.initializationResult());
      const usage = await withTimeout(
        q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      );
      if (usage?.rate_limits_available) windows = claudeWindowsFromUsage(usage.rate_limits);
    } catch {
      // fall through to the second way below
    } finally {
      abort.abort();
      try {
        q.close();
      } catch {}
    }
    if (windows.length) return windows;

    // 2) Some long-lived tokens can't read /usage. Then send one tiny Haiku message and read
    //    the limit numbers that come back with it. This costs a sliver of your 5-hour limit.
    if (env.CLAUDE_ALLOW_PING === "0") throw new Fail("no_limits");
    const events = [];
    const ping = query({
      prompt: "Reply with the single word OK.",
      options: {
        cwd: home,
        env: claudeChildEnv(token, home),
        settingSources: [],
        persistSession: false,
        model: "haiku",
        maxTurns: 1,
        tools: [],
        stderr: () => {},
      },
    });
    await withTimeout(
      (async () => {
        for await (const message of ping) {
          if (message?.type === "rate_limit_event" && message.rate_limit_info) {
            events.push(message.rate_limit_info);
          }
        }
      })(),
    ).catch(() => {});
    windows = claudeWindowsFromEvents(events);
    if (!windows.length) throw new Fail("no_limits");
    return windows;
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- Grok Build (runs on Cursor's backend, uses a Cursor user API key) ----------

const CURSOR_API = "https://api2.cursor.sh";

async function readGrokBuild() {
  const key = env.CURSOR_API_KEY?.trim();
  if (!key) throw new Fail("not_set_up");
  const { accessToken } = await postJson(`${CURSOR_API}/auth/exchange_user_api_key`, {
    bearer: key,
  });
  if (typeof accessToken !== "string" || !accessToken) throw new Fail("sign_in_expired");
  const usage = await postJson(`${CURSOR_API}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, {
    bearer: accessToken,
    headers: { "connect-protocol-version": "1", "x-cursor-client-type": "cli" },
  });
  const plan = usage?.planUsage;
  if (!plan || typeof plan !== "object") throw new Fail("no_limits");
  const resetsAt = toIso(usage.billingCycleEnd);
  const startsAt = toIso(usage.billingCycleStart);
  // Name the plan's period from its real length, the way Grok Build sets it (weekly or monthly).
  const days = startsAt && resetsAt ? Math.round((Date.parse(resetsAt) - Date.parse(startsAt)) / 86_400_000) : null;
  const period = days === null ? "Plan" : days <= 8 ? "Weekly" : days >= 27 && days <= 32 ? "Monthly" : `${days}-day`;
  const windows = [
    ["totalPercentUsed", period],
    ["autoPercentUsed", "Auto models"],
    ["apiPercentUsed", "Other models"],
  ]
    .map(([field, label]) => ({ label, left: leftFromUsedPercent(plan[field]), resetsAt, ...(startsAt ? { startsAt } : {}) }))
    .filter((w) => w.left !== null);
  if (!windows.length) throw new Fail("no_limits");
  return windows;
}

// ---------- Antigravity (Google sign-in, read with the official `agy usage` command) ----------

function findAgy() {
  const candidates = [env.AGY_BIN, join(homedir(), ".local", "bin", "agy"), "agy"];
  return candidates.filter(Boolean);
}

async function readAntigravity() {
  const login = env.ANTIGRAVITY_LOGIN?.trim();
  if (!login) throw new Fail("not_set_up");
  const home = await mkdtemp(join(tmpdir(), "agy-usage-"));
  try {
    // agy reads its Google login from this file. A private copy lives only for this run.
    const dir = join(home, ".gemini", "antigravity-cli");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tokenFile = join(dir, "antigravity-oauth-token");
    await writeFile(tokenFile, login, { mode: 0o600 });
    await chmod(tokenFile, 0o600);

    const childEnv = {
      PATH: env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_UNIFIED_LOGIN: "0",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    };
    const logFile = join(home, "agy.log");
    let result;
    for (const bin of findAgy()) {
      try {
        result = await run(bin, ["--log-file", logFile, "usage", "--json"], {
          cwd: home,
          env: childEnv,
        });
        break;
      } catch (e) {
        if (safeCode(e) !== "not_installed") throw e;
      }
    }
    if (!result) throw new Fail("not_installed");
    if (result.code !== 0) {
      if (/sign in|login|unauthenticated|invalid_grant/i.test(result.stderr)) {
        throw new Fail("sign_in_expired");
      }
      throw new Fail("failed");
    }
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Fail("bad_response");
    }
    if (parsed?.status !== "SUCCESS") throw new Fail("bad_response");
    const windows = [];
    const windowNames = { "5h": "5h", weekly: "weekly" };
    for (const group of parsed?.command?.data?.groups ?? []) {
      const family = String(group?.name ?? "")
        .trim()
        .replace(/^(gemini|claude and gpt)\s+models$/i, "$1")
        .slice(0, 24);
      for (const bucket of group?.buckets ?? []) {
        // Shape only (field names and fixed window words), never numbers or account details.
        if (env.SHAPE_LOG) console.log(`agy shape: group=${family} window=${String(bucket?.window ?? "-").slice(0, 16)} name=${String(bucket?.name ?? "-").slice(0, 32)} keys=${Object.keys(bucket ?? {}).sort().join(",")}`);
        const left = leftFromFraction(bucket?.remaining_fraction);
        if (left === null) continue;
        const span = windowNames[bucket?.window] ?? String(bucket?.name ?? "quota").slice(0, 16);
        windows.push({
          label: `${family || "Antigravity"} ${span}`.trim(),
          left,
          resetsAt: toIso(bucket?.reset_time),
        });
      }
    }
    if (!windows.length) throw new Fail("no_limits");
    return windows;
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- gist ----------

const GH_API = "https://api.github.com";

function gistHeaders() {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${env.GIST_TOKEN}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "ai-usage-widget",
  };
}

async function readPreviousGist() {
  if (!env.GIST_TOKEN || !env.GIST_ID) return null;
  try {
    const res = await withTimeout(
      fetch(`${GH_API}/gists/${encodeURIComponent(env.GIST_ID.trim())}`, {
        headers: gistHeaders(),
      }),
      20_000,
    );
    if (!res.ok) return null;
    const gist = await res.json();
    const text = gist?.files?.[GIST_FILE]?.content;
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function writeGist(payload) {
  if (!env.GIST_TOKEN?.trim() || !env.GIST_ID?.trim()) throw new Fail("not_set_up");
  const res = await withTimeout(
    fetch(`${GH_API}/gists/${encodeURIComponent(env.GIST_ID.trim())}`, {
      method: "PATCH",
      headers: { ...gistHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        files: { [GIST_FILE]: { content: JSON.stringify(payload, null, 2) } },
      }),
    }),
    20_000,
  );
  if (!res.ok) throw new Fail(res.status === 401 || res.status === 404 ? "sign_in_expired" : "failed");
}

// ---------- main ----------

const READERS = [
  { id: "claude", name: "Claude", read: readClaude },
  { id: "grok", name: "Grok Build", read: readGrokBuild },
  { id: "antigravity", name: "Antigravity", read: readAntigravity },
];

async function main() {
  const now = new Date().toISOString();
  const previous = DRY_RUN ? null : await readPreviousGist();
  const results = await Promise.all(
    READERS.map(async (r) => {
      try {
        return { id: r.id, name: r.name, status: "ok", checkedAt: now, windows: await r.read() };
      } catch (e) {
        const code = safeCode(e);
        const old = previous?.providers?.find?.((p) => p?.id === r.id);
        // Keep the last good numbers so the widget still shows something, marked as old.
        if (old?.windows?.length && code !== "not_set_up") {
          return { ...old, status: "stale", problem: code };
        }
        return { id: r.id, name: r.name, status: code === "not_set_up" ? "off" : "error", problem: code, windows: [] };
      }
    }),
  );
  const payload = { version: 1, checkedAt: now, providers: results };

  // The log only ever shows provider names and fixed status words.
  for (const p of results) console.log(`${p.name}: ${p.status}${p.problem ? ` (${p.problem})` : ""}${p.id === "grok" && p.windows?.[0] ? ` [period: ${p.windows[0].label}]` : ""}`);

  if (DRY_RUN) {
    await writeFile("usage.json", JSON.stringify(payload, null, 2));
    console.log("Dry run: wrote usage.json locally, gist not touched.");
    return;
  }
  const outFile = env.OUTPUT_FILE?.trim();
  if (outFile) {
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, JSON.stringify(payload, null, 2));
    console.log("Wrote JSON output.");
  }
  await writeGist(payload);
  console.log("Gist updated.");
}

main().catch((e) => {
  console.log(`Run failed: ${safeCode(e)}`);
  process.exitCode = 1;
});
