import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const SCHEDULER = "/usr/local/bin/pandaos-build-scheduler";
const KB_PER_GB = 1024 * 1024;
const MIN_PROCESS_KB = 20 * 1024;
const CONSUMER_LIMIT = 15;
const OWNER_LIMIT = 8;
const STOP_LOG = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(NodeOS.homedir(), ".pandaos"),
  "host-monitor",
  "stopped.log",
);
const STOPPABLE = new Set([
  "emulator",
  "nest-watch",
  "tsc-watch",
  "backend-app",
  "dev-orchestrator",
  "expo-metro",
  "test-worker",
  "gradle",
]);

const KIND_RULES = [
  { pattern: /^\S*\/ccd-cli\/|^\S*\bclaude\s/, kind: "agent-cli", label: "Claude Code" },
  { pattern: /^\S*\bcodex\b/, kind: "agent-cli", label: "Codex" },
  { pattern: /qemu-system/, kind: "emulator", label: "Emulator" },
  { pattern: /nest start --watch/, kind: "nest-watch", label: "Nest-Watcher" },
  { pattern: /--enable-source-maps/, kind: "backend-app", label: "Backend" },
  { pattern: /\btsc\b.*--watch/, kind: "tsc-watch", label: "tsc-Watcher" },
  { pattern: /\bconcurrently\b/, kind: "dev-orchestrator", label: "Dev-Orchestrator" },
  { pattern: /expo start|\bmetro\b/i, kind: "expo-metro", label: "Expo/Metro" },
  { pattern: /jest-worker|processChild/, kind: "test-worker", label: "Testworker" },
  { pattern: /gradle|kotlin-compiler/i, kind: "gradle", label: "Gradle/Kotlin" },
  { pattern: /browser-profiles/, kind: "agent-browser", label: "Agent-Browser" },
  { pattern: /^\S*(firefox|chromium|chrome)/i, kind: "browser", label: "Browser" },
  { pattern: /ollama|llama-server/, kind: "llm-server", label: "LLM-Server" },
];

const OWNER_RULES = [
  { owner: "9elf26", unit: /9elf26/, folder: /\/9elf26(\/|$)/ },
  { owner: "Chillbro", unit: /chillbro/, folder: /\/chillbro(\/|$)/ },
  { owner: "Kin", unit: /(^|[@-])kin(-|$)/, folder: /\/kin(\/|$)/ },
  { owner: "PandaOS", unit: /pandaos/, folder: /pandaos/ },
  { owner: "T3 Code", unit: /t3code/, folder: /t3code/ },
  { owner: "Breathe and Pray", unit: /breathe/, folder: /breathe/ },
];

const round2 = (value) => Math.round(value * 100) / 100;

function classify(args) {
  const rule = KIND_RULES.find(({ pattern }) => pattern.test(args));
  if (rule?.kind === "emulator") {
    const avd = /-avd\s+(\S+)/.exec(args)?.[1];
    return { kind: rule.kind, label: avd ? `Emulator ${avd}` : rule.label };
  }
  if (rule) return { kind: rule.kind, label: rule.label };
  return { kind: "other", label: NodePath.basename(args.split(/\s+/)[0] ?? "") || "Prozess" };
}

function ownerOf(unit, cwd) {
  const byUnit = unit ? OWNER_RULES.find((rule) => rule.unit.test(unit)) : undefined;
  if (byUnit) return byUnit.owner;
  const byFolder = cwd ? OWNER_RULES.find((rule) => rule.folder.test(cwd)) : undefined;
  return byFolder?.owner ?? "Sonstige";
}

function shortFolder(cwd) {
  if (!cwd) return null;
  const parts = cwd.split("/").filter(Boolean);
  return parts.length <= 3 ? cwd : `…/${parts.slice(-3).join("/")}`;
}

async function readMemory() {
  const text = await NodeFSP.readFile("/proc/meminfo", "utf8");
  const kb = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  const swapTotal = kb("SwapTotal");
  return {
    totalGb: round2(total / KB_PER_GB),
    availableGb: round2(available / KB_PER_GB),
    usedGb: round2((total - available) / KB_PER_GB),
    swapTotalGb: round2(swapTotal / KB_PER_GB),
    swapUsedGb: round2((swapTotal - kb("SwapFree")) / KB_PER_GB),
  };
}

async function readLoad() {
  const fields = (await NodeFSP.readFile("/proc/loadavg", "utf8")).trim().split(/\s+/);
  return {
    one: Number(fields[0]),
    five: Number(fields[1]),
    fifteen: Number(fields[2]),
    cpus: NodeOS.cpus().length,
  };
}

async function readProcesses() {
  const { stdout } = await run("ps", ["-eww", "-o", "pid=,ppid=,rss=,etimes=,args="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        rssKb: Number(match[3]),
        ageSec: Number(match[4]),
        args: match[5] ?? "",
      },
    ];
  });
}

async function readListeners() {
  const { stdout } = await run("ss", ["-H", "-ltnp"]);
  const listeners = new Map();
  for (const line of stdout.split("\n")) {
    const port = Number(line.trim().split(/\s+/)[3]?.split(":").pop());
    if (!Number.isInteger(port)) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      listeners.set(pid, [...(listeners.get(pid) ?? []), port]);
    }
  }
  return listeners;
}

async function readConnections() {
  const { stdout } = await run("ss", ["-H", "-tn", "state", "established"]);
  const connections = new Map();
  for (const line of stdout.split("\n")) {
    const local = line
      .trim()
      .split(/\s+/)
      .find((field) => field.includes(":"));
    const port = Number(local?.split(":").pop());
    if (Number.isInteger(port)) connections.set(port, (connections.get(port) ?? 0) + 1);
  }
  return connections;
}

async function unitOf(pid) {
  const text = await NodeFSP.readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => "");
  return /([^/\s]+\.service)\s*$/m.exec(text)?.[1] ?? null;
}

async function pssKbOf(pid, rssKb) {
  const text = await NodeFSP.readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => "");
  const pss = /^Pss:\s+(\d+)\s+kB/m.exec(text);
  return pss ? Number(pss[1]) : rssKb;
}

async function collect() {
  const [memory, load, processes, listeners, connections] = await Promise.all([
    readMemory(),
    readLoad(),
    readProcesses(),
    readListeners().catch(() => new Map()),
    readConnections().catch(() => new Map()),
  ]);
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const protectedPids = new Set([process.pid]);
  for (
    let pid = process.ppid;
    pid > 1 && !protectedPids.has(pid);
    pid = byPid.get(pid)?.ppid ?? 0
  ) {
    protectedPids.add(pid);
  }
  const ownUnit = await unitOf(process.pid);
  const stopTargets = new Map();
  const rows = await Promise.all(
    processes
      .filter((entry) => entry.rssKb >= MIN_PROCESS_KB)
      .map(async (entry) => {
        const [unit, cwd, pssKb] = await Promise.all([
          unitOf(entry.pid),
          NodeFSP.readlink(`/proc/${entry.pid}/cwd`).catch(() => null),
          pssKbOf(entry.pid, entry.rssKb),
        ]);
        const { kind, label } = classify(entry.args);
        const stoppable = STOPPABLE.has(kind) && !protectedPids.has(entry.pid);
        if (stoppable) {
          stopTargets.set(
            entry.pid,
            unit !== null && unit !== ownUnit
              ? { type: "unit", unit }
              : { type: "pid", pid: entry.pid },
          );
        }
        return {
          pid: entry.pid,
          kind,
          label,
          owner: ownerOf(unit, cwd),
          gb: round2(pssKb / KB_PER_GB),
          folder: shortFolder(cwd),
          ports: [...new Set(listeners.get(entry.pid) ?? [])].map((port) => ({
            port,
            connections: connections.get(port) ?? 0,
          })),
          ageMinutes: Math.round(entry.ageSec / 60),
          stoppable,
        };
      }),
  );
  rows.sort((a, b) => b.gb - a.gb);
  const totals = new Map();
  for (const row of rows) {
    const total = totals.get(row.owner) ?? { gb: 0, processes: 0 };
    totals.set(row.owner, { gb: total.gb + row.gb, processes: total.processes + 1 });
  }
  return {
    reading: {
      takenAt: new Date().toISOString(),
      host: NodeOS.hostname(),
      memory,
      load,
      owners: [...totals]
        .map(([owner, total]) => ({ owner, gb: round2(total.gb), processes: total.processes }))
        .sort((a, b) => b.gb - a.gb)
        .slice(0, OWNER_LIMIT),
      consumers: rows.filter((row, index) => index < CONSUMER_LIMIT || row.stoppable),
    },
    stopTargets,
  };
}

const text = (value) => (typeof value === "string" ? value : "");
const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function productOf(job) {
  if (text(job.product)) return text(job.product);
  const path = text(job.project);
  const marker = path.indexOf("/.worktrees/");
  const name = marker >= 0 ? NodePath.basename(path.slice(0, marker)) : NodePath.basename(path);
  return name.replace(/-[0-9a-f]{7,}$/, "") || "unbekannt";
}

function taskOf(job) {
  if (text(job.label)) return text(job.label);
  const words = text(job.command)
    .split(/\s+/)
    .filter((word) => word && !word.startsWith("-"));
  return words
    .slice(0, 3)
    .map((word) => NodePath.basename(word))
    .join(" ")
    .slice(0, 48);
}

async function readBuilds() {
  try {
    const { stdout } = await run(SCHEDULER, ["--json", "status", "15"], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const raw = JSON.parse(stdout);
    if (raw.event === "error")
      return { available: false, error: raw.error ?? "Scheduler-Fehler", jobs: [] };
    const jobs = (raw.jobs ?? [])
      .filter((job) => ["running", "starting", "queued"].includes(text(job.state)))
      .map((job) => ({
        id: text(job.id),
        sequence: number(job.sequence) ?? 0,
        state: text(job.state) === "queued" ? "queued" : "running",
        product: productOf(job),
        task: taskOf(job),
        worker: text(job.worker) || "local",
        reason: text(job.wait_reason) || text(job.reason) || null,
      }))
      .sort((a, b) =>
        a.state === b.state ? a.sequence - b.sequence : a.state === "running" ? -1 : 1,
      );
    return { available: true, error: null, jobs };
  } catch (error) {
    return { available: false, error: String(error.message ?? error).slice(0, 160), jobs: [] };
  }
}

async function stop(input) {
  const { stopTargets, reading } = await collect();
  const target = stopTargets.get(input.pid);
  const row = reading.consumers.find((entry) => entry.pid === input.pid);
  if (!target || !row)
    throw new Error("Dieser Prozess darf nicht beendet werden oder läuft nicht mehr");
  const entry = {
    at: new Date().toISOString(),
    target,
    reason: "manual",
    source: "t3code",
    label: row.label,
  };
  await NodeFSP.mkdir(NodePath.dirname(STOP_LOG), { recursive: true });
  try {
    if (target.type === "unit") {
      await run("systemctl", ["--user", "stop", target.unit], { timeout: 30000 });
    } else {
      process.kill(target.pid, "SIGTERM");
    }
  } catch (error) {
    const message = String(error.message ?? error);
    await NodeFSP.appendFile(
      STOP_LOG,
      `${JSON.stringify({ ...entry, result: "failed", message })}\n`,
    );
    throw new Error(`${row.label} ließ sich nicht beenden: ${message.slice(0, 120)}`, {
      cause: error,
    });
  }
  await NodeFSP.appendFile(STOP_LOG, `${JSON.stringify({ ...entry, result: "stopped" })}\n`);
  return { ok: true, message: `${row.label} beendet` };
}

export default {
  async activate(context) {
    const snapshot = async () => (await collect()).reading;
    context.registerCommand("snapshot", snapshot);
    context.registerTool("host-status", snapshot);
    context.registerCommand("builds", readBuilds);
    context.registerTool("host-builds", readBuilds);
    context.registerCommand("stop", stop);
  },
};
