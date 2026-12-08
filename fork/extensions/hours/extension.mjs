import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const PROTOCOL = "2025-06-18";
const DATA = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(NodeOS.homedir(), ".pandaos"),
  "plugin-settings",
  "hours-mcp",
  "data",
);
const UPSTREAM = {
  "read-day": "read_day",
  "read-week": "read_week",
  "search-targets": "search_targets",
  "read-task-options": "read_task_options",
  "prepare-time-logs": "prepare_time_logs",
  "prepare-task-batch": "prepare_task_batch",
  "read-proposal": "read_time_log_batch",
};

let sessionId;
let counter = 0;

async function proxyEndpoint() {
  const text = await NodeFSP.readFile(NodePath.join(DATA, "proxy.json"), "utf8").catch(() => null);
  if (!text) {
    throw new Error("HOURS ist in PandaOS nicht eingerichtet (Einstellungen → Plugins → HOURS).");
  }
  const { port, secret } = JSON.parse(text);
  return { url: `http://127.0.0.1:${port}/mcp`, secret };
}

function parseBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .at(-1);
  if (!data) throw new Error("Leere Antwort von HOURS");
  return JSON.parse(data);
}

async function rpc(endpoint, body, withSession) {
  const headers = {
    authorization: `Bearer ${endpoint.secret}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (withSession && sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = PROTOCOL;
  }
  let response;
  try {
    response = await fetch(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error("Der PandaOS-HOURS-Proxy antwortet nicht. Läuft PandaOS auf diesem Server?");
  }
  const text = await response.text();
  if (response.status === 401) throw new Error("Der PandaOS-HOURS-Proxy lehnt den Zugang ab.");
  if (!response.ok && !text) throw new Error(`HOURS antwortet mit HTTP ${response.status}`);
  return { response, payload: text ? parseBody(text) : null };
}

async function openSession(endpoint) {
  const { response, payload } = await rpc(
    endpoint,
    {
      jsonrpc: "2.0",
      id: ++counter,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: "t3code-hours", version: "1.0.0" },
      },
    },
    false,
  );
  if (payload?.error) throw new Error(payload.error.message);
  sessionId = response.headers.get("mcp-session-id") ?? undefined;
  await rpc(endpoint, { jsonrpc: "2.0", method: "notifications/initialized" }, true);
}

async function callHours(name, args) {
  const endpoint = await proxyEndpoint();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0 || sessionId === undefined) await openSession(endpoint);
    const { response, payload } = await rpc(
      endpoint,
      { jsonrpc: "2.0", id: ++counter, method: "tools/call", params: { name, arguments: args } },
      true,
    );
    if ((response.status === 404 || response.status === 400) && attempt === 0) {
      sessionId = undefined;
      continue;
    }
    if (payload?.error) throw new Error(payload.error.message);
    const result = payload?.result;
    if (!result) throw new Error("Keine Antwort von HOURS");
    const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
    if (result.isError) throw new Error(text || "HOURS hat die Anfrage abgelehnt");
    return result.structuredContent ?? JSON.parse(text);
  }
  throw new Error("HOURS ist nicht erreichbar");
}

function mondayOf(date) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

async function week(input) {
  const from = input?.from ?? mondayOf(new Date().toISOString().slice(0, 10));
  try {
    return await callHours("read_week", { from: mondayOf(from) });
  } catch (error) {
    return { state: "error", next: String(error.message ?? error) };
  }
}

export default {
  async activate(context) {
    context.registerCommand("week", week);
    for (const [tool, upstream] of Object.entries(UPSTREAM)) {
      context.registerTool(tool, (input) => callHours(upstream, input ?? {}));
    }
  },
};
