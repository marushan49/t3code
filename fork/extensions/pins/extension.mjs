import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const FILE = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(NodeOS.homedir(), ".pandaos"),
  "plugin-settings",
  "pins",
  "pins.json",
);
const LINK = /^https?:\/\/\S+$/i;

let queue = Promise.resolve();
const exclusive = (task) => {
  const result = queue.then(task, task);
  queue = result.catch(() => undefined);
  return result;
};

async function readPins() {
  const text = await NodeFSP.readFile(FILE, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!text) return [];
  return JSON.parse(text).values?.pins ?? [];
}

async function writePins(pins) {
  await NodeFSP.mkdir(NodePath.dirname(FILE), { recursive: true, mode: 0o700 });
  const temporary = `${FILE}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, JSON.stringify({ version: 2, values: { pins } }), {
    mode: 0o600,
  });
  await NodeFSP.rename(temporary, FILE);
}

const scopeOf = (invocation) => `t3:${invocation?.projectId ?? "host"}`;

function newPin(workspaceId, fields) {
  const text = fields.text.trim();
  if (!text) throw new Error("Der Text ist leer");
  const title = fields.title?.trim();
  const label = fields.label?.trim();
  return {
    id: NodeCrypto.randomUUID(),
    workspaceId,
    text,
    ...(title ? { title } : {}),
    ...(label ? { label } : {}),
    ...(LINK.test(text) ? { url: text } : {}),
    createdAt: Date.now(),
  };
}

const publicPin = (pin) => ({
  id: pin.id,
  text: pin.text,
  title: pin.title,
  label: pin.label,
  url: pin.url,
  createdAt: pin.createdAt,
  source: pin.workspaceId.startsWith("t3:") ? "t3" : "pandaos",
});

export default {
  async activate(context) {
    const add = (workspaceId) => (input) =>
      exclusive(async () => {
        const pin = newPin(workspaceId, input);
        await writePins([pin, ...(await readPins())]);
        return { ok: true, message: "Angepinnt", pin: publicPin(pin) };
      });
    const remove = (workspaceId) => (input) =>
      exclusive(async () => {
        const pins = await readPins();
        const match = pins.find(
          (pin) => pin.id === input.id && (workspaceId === null || pin.workspaceId === workspaceId),
        );
        if (!match) throw new Error("Pin nicht gefunden");
        await writePins(pins.filter((pin) => pin.id !== input.id));
        return { ok: true, message: "Pin gelöst", id: input.id };
      });

    context.registerCommand("list", async () => ({
      pins: (await readPins()).map(publicPin),
    }));
    context.registerCommand("add", add("t3:host"));
    context.registerCommand("remove", remove(null));
    context.registerTool("pin-add", (input, invocation) => add(scopeOf(invocation))(input));
    context.registerTool("pin-remove", (input, invocation) => remove(scopeOf(invocation))(input));
    context.registerTool("pin-list", async (input, invocation) => {
      const scope = scopeOf(invocation);
      const pins = (await readPins()).filter(
        (pin) => pin.workspaceId === scope && (!input?.label || pin.label === input.label),
      );
      return { pins: pins.map(publicPin) };
    });
  },
};
