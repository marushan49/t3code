import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const STORE = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(NodeOS.homedir(), ".pandaos"),
  "wake-on-lan",
  "devices.json",
);
const SSH_TARGET = /^[A-Za-z0-9._@-]+$/;
const POWER = {
  windows: { shutdown: "shutdown /s /t 5", restart: "shutdown /r /t 5" },
  linux: {
    shutdown: "sudo -n systemctl --no-block poweroff",
    restart: "sudo -n systemctl --no-block reboot",
  },
};

const normalizeMac = (mac) => mac.toLowerCase().replace(/[^0-9a-f]/g, "");

async function loadDevices() {
  const text = await NodeFSP.readFile(STORE, "utf8").catch(() => null);
  if (!text) return [];
  return (JSON.parse(text).devices ?? []).filter((device) => !device.hidden);
}

async function findDevice(mac) {
  const wanted = normalizeMac(mac);
  const device = (await loadDevices()).find((entry) => normalizeMac(entry.mac) === wanted);
  if (!device) throw new Error(`Unbekanntes Gerät ${mac}`);
  return device;
}

async function isOnline(ip) {
  if (!ip) return false;
  try {
    await run("ping", ["-c", "1", "-W", "1", ip], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function lanBroadcast() {
  const { stdout: route } = await run("ip", ["-4", "route", "show", "default"]);
  const iface = route.match(/\bdev (\S+)/)?.[1];
  if (!iface) throw new Error("Keine Standardroute gefunden");
  const { stdout: addr } = await run("ip", ["-4", "-o", "addr", "show", "dev", iface]);
  const broadcast = addr.match(/\bbrd (\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!broadcast) throw new Error(`Keine Broadcast-Adresse auf ${iface}`);
  return broadcast;
}

async function sendMagicPacket(mac) {
  const bytes = Buffer.from(normalizeMac(mac), "hex");
  if (bytes.length !== 6) throw new Error(`Ungültige MAC ${mac}`);
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
  const broadcast = await lanBroadcast();
  const socket = NodeDgram.createSocket("udp4");
  await new Promise((resolve, reject) => socket.bind(() => resolve()).once("error", reject));
  socket.setBroadcast(true);
  try {
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve, reject) =>
        socket.send(packet, 9, broadcast, (error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    socket.close();
  }
  return broadcast;
}

async function listDevices() {
  const devices = await loadDevices();
  const rows = await Promise.all(
    devices.map(async (device) => ({
      mac: device.mac,
      name: device.name ?? device.hostname ?? device.mac,
      ip: device.ip,
      favorite: Boolean(device.favorite),
      online: await isOnline(device.ip),
      canPower: Boolean(device.ssh && device.system && POWER[device.system]),
    })),
  );
  rows.sort(
    (a, b) =>
      Number(b.favorite) - Number(a.favorite) ||
      Number(a.online) - Number(b.online) ||
      a.name.localeCompare(b.name),
  );
  return { host: NodeOS.hostname(), devices: rows };
}

export default {
  async activate(context) {
    const wake = async (input) => {
      const device = await findDevice(input.mac);
      const broadcast = await sendMagicPacket(device.mac);
      return {
        ok: true,
        message: `Magic Packet an ${device.name ?? device.mac} über ${broadcast} gesendet`,
      };
    };
    context.registerCommand("list", listDevices);
    context.registerTool("devices", listDevices);
    context.registerCommand("wake", wake);
    context.registerTool("wake-device", wake);
    context.registerCommand("power", async (input) => {
      const device = await findDevice(input.mac);
      const command = device.system ? POWER[device.system]?.[input.action] : undefined;
      if (!device.ssh || !SSH_TARGET.test(device.ssh) || !command) {
        throw new Error("Für dieses Gerät ist kein SSH-Zugang eingerichtet");
      }
      await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", device.ssh, command], {
        timeout: 20000,
      });
      return {
        ok: true,
        message: `${input.action === "restart" ? "Neustart" : "Herunterfahren"} an ${device.name ?? device.mac} gesendet`,
      };
    });
  },
};
