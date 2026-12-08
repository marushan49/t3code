import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MAX_BYTES = 512 * 1024;
const HOME = NodeOS.homedir();
const USAGE_FILE = NodePath.join(
  process.env.PASEO_HOME ?? NodePath.join(HOME, ".pandaos"),
  "plugin-settings",
  "skill-deck",
  "data",
  "usage.json",
);

const hash = (value) => NodeCrypto.createHash("sha256").update(value).digest("hex");

function skillRoots(cwd) {
  const roots = (base, scope) => [
    { directory: NodePath.join(base, ".agents/skills"), scope, providers: ["codex", "opencode"] },
    { directory: NodePath.join(base, ".claude/skills"), scope, providers: ["claude"] },
    { directory: NodePath.join(base, ".codex/skills"), scope, providers: ["codex"] },
    { directory: NodePath.join(base, ".github/skills"), scope, providers: ["copilot"] },
    { directory: NodePath.join(base, ".opencode/skills"), scope, providers: ["opencode"] },
  ];
  return [
    ...roots(HOME, "global"),
    {
      directory: NodePath.join(HOME, ".config/opencode/skills"),
      scope: "global",
      providers: ["opencode"],
    },
    { directory: NodePath.join(HOME, ".pi/agent/skills"), scope: "global", providers: ["pi"] },
    { directory: NodePath.join(HOME, ".t3/userdata/skills"), scope: "global", providers: ["t3"] },
    {
      directory: NodePath.join(HOME, ".codex/plugins/cache"),
      scope: "global",
      providers: ["codex"],
    },
    {
      directory: NodePath.join(HOME, ".claude/plugins/cache"),
      scope: "global",
      providers: ["claude"],
    },
    ...(cwd ? roots(cwd, "project") : []),
  ];
}

function frontMatter(content, key) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  if (!header) return "";
  const lines = header.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (index < 0) return "";
  const first = lines[index].slice(key.length + 1).trim();
  let value = first;
  if (/^[|>][+-]?$/.test(first) || first === "") {
    const block = [];
    for (const line of lines.slice(index + 1)) {
      if (line.trim() !== "" && !/^\s/.test(line)) break;
      block.push(line.trim());
    }
    value = block.join(first.startsWith("|") ? "\n" : " ").trim();
  } else if (/^(["']).*\1$/.test(first)) {
    value = first.slice(1, -1);
  }
  return value.slice(0, key === "name" ? 200 : 1000);
}

async function readSkillContent(file) {
  const info = await NodeFSP.stat(file);
  if (!info.isFile()) throw new Error("SKILL.md ist keine Datei");
  if (info.size > MAX_BYTES) return { content: null, truncated: true };
  return { content: await NodeFSP.readFile(file, "utf8"), truncated: false };
}

async function scanSkills(roots) {
  const skills = new Map();
  const warnings = [];
  for (const root of roots) {
    let remaining = 5000;
    const add = async (file, broken) => {
      let canonical = null;
      let content = null;
      let health = broken ? "broken" : "ok";
      try {
        canonical = await NodeFSP.realpath(file);
        content = (await readSkillContent(canonical)).content;
        if (content === null) health = "unreadable";
      } catch {
        health = broken ? "broken" : "unreadable";
      }
      const id = hash(canonical ?? file);
      const existing = skills.get(id);
      if (existing) {
        existing.paths = [...new Set([...existing.paths, file])];
        existing.scopes = [...new Set([...existing.scopes, root.scope])];
        existing.providers = [...new Set([...existing.providers, ...root.providers])];
        return;
      }
      skills.set(id, {
        id,
        name: frontMatter(content ?? "", "name") || NodePath.basename(NodePath.dirname(file)),
        description: frontMatter(content ?? "", "description"),
        scopes: [root.scope],
        providers: [...root.providers],
        paths: [file],
        realPath: canonical,
        contentHash: content === null ? null : hash(content),
        health,
        usage: [],
      });
    };
    const walk = async (directory, depth, ancestors) => {
      if (depth > 7 || --remaining < 0) return;
      let canonical;
      try {
        canonical = await NodeFSP.realpath(directory);
      } catch {
        return;
      }
      if (ancestors.has(canonical)) return;
      const visited = new Set([...ancestors, canonical]);
      let entries;
      try {
        entries = await NodeFSP.readdir(directory, { withFileTypes: true });
      } catch (error) {
        warnings.push(`Verzeichnis nicht lesbar: ${directory} (${error.code ?? "Fehler"})`);
        return;
      }
      if (entries.some((entry) => entry.name === "SKILL.md")) {
        const file = NodePath.join(directory, "SKILL.md");
        const info = await NodeFSP.lstat(file);
        await add(file, info.isSymbolicLink() && !(await NodeFSP.stat(file).catch(() => null)));
        return;
      }
      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const child = NodePath.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          const target = await NodeFSP.stat(child).catch(() => null);
          if (!target) await add(NodePath.join(child, "SKILL.md"), true);
          else if (target.isDirectory()) await walk(child, depth + 1, visited);
        } else if (entry.isDirectory()) {
          await walk(child, depth + 1, visited);
        }
      }
    };
    await walk(root.directory, 0, new Set());
    if (remaining < 0) warnings.push(`Scan-Grenze erreicht: ${root.directory}`);
  }
  return {
    skills: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    warnings,
  };
}

function findIssues(skills) {
  const findings = [];
  const names = new Map();
  const contents = new Map();
  for (const skill of skills) {
    if (skill.health !== "ok") {
      findings.push({
        id: `health-${skill.id}`,
        title:
          skill.health === "broken"
            ? `Kaputter Verweis: ${skill.name}`
            : `Nicht lesbar: ${skill.name}`,
        evidence: skill.paths,
      });
    }
    const key = skill.name.toLowerCase();
    names.set(key, [...(names.get(key) ?? []), skill]);
    if (skill.contentHash) {
      contents.set(skill.contentHash, [...(contents.get(skill.contentHash) ?? []), skill]);
    }
  }
  for (const [name, group] of names) {
    if (group.length < 2) continue;
    const different = new Set(group.map((skill) => skill.contentHash)).size > 1;
    findings.push({
      id: `name-${hash(name)}`,
      title: different
        ? `Gleicher Name, anderer Inhalt: ${group[0].name}`
        : `Gleicher Name an mehreren Orten: ${group[0].name}`,
      evidence: group.flatMap((skill) => skill.paths),
    });
  }
  for (const [digest, group] of contents) {
    if (group.length > 1) {
      findings.push({
        id: `content-${digest}`,
        title: `Identischer Inhalt in getrennten Dateien: ${group[0].name}`,
        evidence: group.flatMap((skill) => skill.paths),
      });
    }
  }
  return findings;
}

async function readUsage() {
  const text = await NodeFSP.readFile(USAGE_FILE, "utf8").catch(() => null);
  if (!text) return { since: null, records: [] };
  const state = JSON.parse(text);
  return { since: state.since ?? null, records: state.records ?? [] };
}

export default {
  async activate(context) {
    async function listProjects() {
      const snapshot = await context.callT3("projects.list", {}).catch(() => ({ projects: [] }));
      return (snapshot.projects ?? [])
        .filter((project) => !project.archivedAt)
        .map((project) => ({
          id: project.id,
          name: project.title,
          directory: project.workspaceRoot,
        }));
    }

    async function inventory(input) {
      const projects = await listProjects();
      const selected = projects.find((project) => project.id === input?.projectId);
      const { skills, warnings } = await scanSkills(skillRoots(selected?.directory));
      const usage = await readUsage();
      for (const record of usage.records) {
        const skill = skills.find((entry) => entry.id === record.skillId);
        if (skill) {
          skill.usage.push({
            provider: record.provider,
            count: record.count,
            lastUsedAt: record.lastUsedAt,
          });
        }
      }
      return {
        scannedAt: new Date().toISOString(),
        projectId: selected?.id ?? null,
        projects,
        skills,
        findings: findIssues(skills),
        warnings,
        usageSince: usage.since,
      };
    }

    context.registerCommand("inventory", inventory);
    context.registerCommand("detail", async (input) => {
      const { skills } = await inventory(input);
      const skill = skills.find((entry) => entry.id === input.id);
      if (!skill?.realPath) throw new Error("Skill nicht gefunden");
      const { content, truncated } = await readSkillContent(skill.realPath);
      return { skill, content, truncated };
    });
    context.registerTool("skills-search", async (input) => {
      const result = await inventory(input);
      const query = (input?.query ?? "").trim().toLowerCase();
      return {
        skills: result.skills
          .filter(
            (skill) =>
              !query ||
              skill.name.toLowerCase().includes(query) ||
              skill.description.toLowerCase().includes(query),
          )
          .slice(0, 40)
          .map(({ name, description, providers, scopes, paths, health }) => ({
            name,
            description,
            providers,
            scopes,
            paths,
            health,
          })),
      };
    });
  },
};
