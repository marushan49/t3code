import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const FILE = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(NodeOS.homedir(), ".pandaos"),
  "plugin-settings",
  "mcp-garden",
  "data",
  "garden.json",
);
const RESERVED = new Set(["t3-code", "t3-code-direct", "paseo"]);

const t3Name = (name) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 48);

async function readGarden() {
  let text;
  try {
    text = await NodeFSP.readFile(FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { servers: {} };
    throw new Error(`${FILE} lässt sich nicht lesen: ${error.message}`, { cause: error });
  }
  let garden;
  try {
    garden = JSON.parse(text);
  } catch (error) {
    throw new Error(`garden.json ist kein gültiges JSON: ${error.message}`, { cause: error });
  }
  return { ...garden, servers: garden.servers ?? {} };
}

async function writeGarden(garden) {
  const temporary = `${FILE}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(garden, null, 2)}\n`, { mode: 0o600 });
  await NodeFSP.rename(temporary, FILE);
}

function variables(record) {
  return Object.entries(record ?? {}).map(([name, value]) => ({
    name,
    value: String(value),
    sensitive: true,
  }));
}

function toT3(server) {
  if (server.type === "stdio") {
    return {
      enabled: server.enabled !== false,
      transport: {
        type: "stdio",
        command: server.command,
        args: server.args ?? [],
        env: variables(server.env),
      },
    };
  }
  if (server.type === "http") {
    return {
      enabled: server.enabled !== false,
      transport: { type: "http", url: server.url, headers: variables(server.headers) },
    };
  }
  return null;
}

function target(server) {
  if (server.type !== "stdio") {
    try {
      return new URL(server.url).host;
    } catch {
      return server.url ?? "";
    }
  }
  const command = NodePath.basename(server.command ?? "");
  const first = (server.args ?? []).find((arg) => !arg.startsWith("-"));
  return first ? `${command} ${first}` : command;
}

export default {
  async activate(context) {
    const stateFile = NodePath.join(context.storagePath, "synced.json");

    const readSynced = async () =>
      JSON.parse(await NodeFSP.readFile(stateFile, "utf8").catch(() => "[]"));

    async function t3Servers() {
      const settings = await context.callT3("settings.get", {});
      return settings.mcpServers ?? settings.settings?.mcpServers ?? {};
    }

    async function sync() {
      const garden = await readGarden();
      const previous = await readSynced();
      const patch = {};
      const names = [];
      const skipped = [];
      for (const [name, server] of Object.entries(garden.servers)) {
        const mapped = t3Name(name);
        const config = toT3(server);
        if (!config || !mapped || RESERVED.has(mapped)) {
          skipped.push(name);
          continue;
        }
        patch[mapped] = config;
        names.push(mapped);
      }
      for (const stale of previous) if (!names.includes(stale)) patch[stale] = null;
      if (Object.keys(patch).length > 0)
        await context.callT3("settings.update", { mcpServers: patch });
      await NodeFSP.mkdir(context.storagePath, { recursive: true });
      await NodeFSP.writeFile(stateFile, JSON.stringify(names));
      return { ok: true, message: `${names.length} Server in T3 abgeglichen`, skipped };
    }

    async function list() {
      const garden = await readGarden();
      const known = await t3Servers().catch(() => ({}));
      const servers = Object.entries(garden.servers).map(([name, server]) => {
        const mapped = t3Name(name);
        const config = toT3(server);
        const inT3 = known[mapped];
        return {
          name,
          t3Name: mapped,
          type: server.type,
          target: target(server),
          note: server.note ?? "",
          enabled: server.enabled !== false,
          supported: Boolean(config) && !RESERVED.has(mapped),
          inT3: Boolean(inT3),
          t3Enabled: Boolean(inT3?.enabled),
        };
      });
      return { servers };
    }

    context.registerCommand("list", list);
    context.registerTool("servers", list);
    context.registerCommand("sync", sync);
    context.registerCommand("toggle", async (input) => {
      const garden = await readGarden();
      const server = garden.servers[input.name];
      if (!server) throw new Error(`Server ${input.name} steht nicht im Garten`);
      await writeGarden({
        ...garden,
        servers: { ...garden.servers, [input.name]: { ...server, enabled: input.enabled } },
      });
      return sync();
    });
    if (context.settings.autoSync !== false) {
      await sync().catch((error) =>
        console.error("MCP-Garten: Abgleich fehlgeschlagen", error.message),
      );
    }
  },
};
