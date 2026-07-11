import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import WebSocket from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const portArg = process.argv.find((arg) => arg.startsWith("--port="));
const port = Number(portArg?.split("=")[1] || process.env.CODEX_RTL_PORT || 9223);

if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error("CODEX_RTL_PORT must be an integer between 1024 and 65535.");
}

const css = readFileSync(resolve(root, "src", "rtl-style.css"), "utf8");
const injected = readFileSync(resolve(root, "src", "injected.js"), "utf8");

if (dryRun) {
  if (!css.includes("unicode-bidi") || !injected.includes("MutationObserver")) {
    throw new Error("RTL assets look incomplete.");
  }
  console.log("OK: RTL assets are present.");
  process.exit(0);
}

// Chromium's --remote-debugging-address flag is not always honored the same way across
// launch paths (e.g. MSIX/AppsFolder activation can drop or reinterpret it), so DevTools
// sometimes ends up bound to the IPv6 loopback ([::1]) instead of 127.0.0.1. Probe both.
const HOSTS = ["127.0.0.1", "[::1]", "localhost"];
const FETCH_TIMEOUT_MS = 3000;
const MAX_ATTEMPTS = 20;
const RETRY_DELAY_MS = 1000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function tryHost(host) {
  const endpoint = `http://${host}:${port}/json`;
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      return { host, error: new Error(`DevTools endpoint returned HTTP ${response.status}.`) };
    }
    return { host, targets: await response.json() };
  } catch (error) {
    const reason = error.name === "TimeoutError" || error.name === "AbortError"
      ? `timed out after ${FETCH_TIMEOUT_MS}ms`
      : error.message;
    return { host, error: new Error(`${endpoint}: ${reason}`) };
  }
}

async function getTargets() {
  const results = await Promise.all(HOSTS.map(tryHost));
  const hit = results.find((r) => r.targets);
  if (hit) {
    if (hit.host !== "127.0.0.1") {
      console.log(`Note: DevTools responded on ${hit.host} instead of 127.0.0.1.`);
    }
    return hit.targets;
  }
  const details = results.map((r) => `  - ${r.error.message}`).join("\n");
  throw new Error(
    `Cannot reach DevTools on any of [${HOSTS.join(", ")}] at port ${port}:\n${details}\n` +
    `This usually means a firewall/antivirus is blocking the local DevTools port, ` +
    `or Codex did not actually start with --remote-debugging-port. ` +
    `Check Task Manager for a stray Codex.exe process and re-run the launcher.`
  );
}

async function getTargetsWithRetry() {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const targets = await getTargets();
      console.log(`Found ${targets.length} DevTools target(s) on attempt ${attempt}.`);
      return targets;
    } catch (error) {
      lastError = error;
      console.log(`Attempt ${attempt}/${MAX_ATTEMPTS}: ${error.message}`);
      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

function isLikelyCodexTarget(target) {
  const haystack = `${target.title || ""} ${target.url || ""}`.toLowerCase();
  return target.webSocketDebuggerUrl && (
    haystack.includes("codex") ||
    haystack.includes("chatgpt.com") ||
    haystack.includes("app://")
  );
}

function assertLocalDevToolsUrl(wsUrl) {
  const url = new URL(wsUrl);
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new Error(`Refusing non-local DevTools target: ${url.hostname}`);
  }
}

function evaluate(wsUrl, expression) {
  assertLocalDevToolsUrl(wsUrl);
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    const id = 1;
    const timeout = setTimeout(() => {
      ws.close();
      rejectPromise(new Error("Timed out while injecting CSS."));
    }, 8000);

    ws.on("open", () => {
      ws.send(JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: {
          expression,
          awaitPromise: false,
          returnByValue: true
        }
      }));
    });

    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.id !== id) return;
      clearTimeout(timeout);
      ws.close();
      if (message.error || message.result?.exceptionDetails) {
        rejectPromise(new Error(JSON.stringify(message.error || message.result.exceptionDetails)));
      } else {
        resolvePromise(message.result);
      }
    });

    ws.on("error", (error) => {
      clearTimeout(timeout);
      rejectPromise(error);
    });
  });
}

const targets = await getTargetsWithRetry();
const candidates = targets.filter(isLikelyCodexTarget);

if (candidates.length === 0) {
  const titles = targets.map((t) => `${t.title || "(no title)"} :: ${t.url || ""}`).join("\n  ");
  throw new Error(
    `No Codex-like renderer target found among ${targets.length} target(s). ` +
    `Open a Codex conversation and try again.\nTargets seen:\n  ${titles || "(none)"}`
  );
}

const expression = `
(() => {
  window.__CODEX_RTL_STYLE__ = ${JSON.stringify(css)};
  const source = ${JSON.stringify(injected)};
  (0, eval)(source);
  return Boolean(window.__CODEX_RTL_ACTIVE__);
})()
`;

for (const target of candidates) {
  await evaluate(target.webSocketDebuggerUrl, expression);
  console.log(`Injected RTL fix into: ${target.title || target.url}`);
}
