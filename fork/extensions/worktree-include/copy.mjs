// Derived from cprecioso/paseo-worktreeinclude (MIT); see ./LICENSE in the extension root.
// Copyright (c) 2026 Carlos Precioso.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const INCLUDE_FILE = ".worktreeinclude";
const GIT_CONFIG_ARGS = ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"];
const COMMAND_LINE_BATCH_CHARS = 16_000;

async function git(cwd, args, input) {
  const child = exec("git", [...GIT_CONFIG_ARGS, ...args], { cwd, maxBuffer: 64 * 1024 * 1024 });
  if (input !== undefined) child.child.stdin?.end(input);
  const { stdout } = await child;
  return stdout;
}

const splitNul = (text) => text.split("\0").filter(Boolean);
const isDirectory = (entry) => entry.endsWith("/");

async function checkIgnore(cwd, args, paths) {
  const input = paths.map((path) => `./${path}\0`).join("");
  let output;
  try {
    output = await git(cwd, [...args, "check-ignore", "--stdin", "-z"], input);
  } catch (error) {
    if (error.code === 1) return [];
    throw error;
  }
  return splitNul(output).map((path) => path.replace(/^\.\//, ""));
}

export async function copyWorktreeIncludes(worktree, source) {
  if (!NodeFS.existsSync(NodePath.join(source, INCLUDE_FILE))) return { kind: "no-include-file" };
  const matches = await findIncludedFiles(source);
  if (matches.length === 0) return { kind: "copied", copied: [], skipped: [] };
  const ignored = await checkIgnore(source, [], matches);
  const copied = [];
  const skipped = [];
  for (const file of ignored) {
    const dest = NodePath.join(worktree, file);
    if (NodeFS.existsSync(dest)) {
      skipped.push(file);
      continue;
    }
    await NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true });
    await NodeFSP.copyFile(NodePath.join(source, file), dest, NodeFS.constants.COPYFILE_FICLONE);
    copied.push(file);
  }
  return { kind: "copied", copied, skipped };
}

export async function mainCheckout(worktree) {
  const listing = await git(worktree, ["worktree", "list", "--porcelain"]);
  const first = listing.split("\n").find((line) => line.startsWith("worktree "));
  if (!first) throw new Error("Kein Haupt-Checkout gefunden");
  return first.slice("worktree ".length).trim();
}

async function findIncludedFiles(source) {
  const ignored = splitNul(
    await git(source, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]),
  );
  if (ignored.length === 0) return [];
  const ignoreCase = await sourceIgnoresCase(source);
  const patterns = parsePatterns(
    await NodeFSP.readFile(NodePath.join(source, INCLUDE_FILE), "utf8"),
  );
  const matched = new Set(await matchIncludePatterns(source, ignored, ignoreCase));
  const files = ignored.filter((entry) => !isDirectory(entry) && matched.has(entry));
  const searched = new Set();
  const directories = await checkIgnore(source, [], ignored.filter(isDirectory));
  for (const directory of directories) {
    if (matched.has(directory)) {
      searched.add(directory);
      continue;
    }
    for (const pattern of patterns) {
      const inside = searchedPathInside(pattern, directory, ignoreCase);
      if (inside !== null) searched.add(inside);
    }
  }
  if (searched.size === 0) return files;
  const pathspecs = [...searched].map(
    (path) => `:(${ignoreCase ? "literal,icase" : "literal"})${path}`,
  );
  const inside = [];
  for (const batch of commandLineBatches(pathspecs)) {
    const listed = await git(source, [
      "ls-files",
      "--others",
      "--ignored",
      `--exclude-from=${INCLUDE_FILE}`,
      "-z",
      "--",
      ...batch,
    ]);
    inside.push(...splitNul(listed));
  }
  return [...new Set([...files, ...inside])];
}

function commandLineBatches(args) {
  const batches = [];
  let batch = [];
  let length = 0;
  for (const arg of args) {
    if (batch.length > 0 && length + arg.length + 1 > COMMAND_LINE_BATCH_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(arg);
    length += arg.length + 1;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

async function matchIncludePatterns(source, entries, ignoreCase) {
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-worktree-include-"));
  try {
    await git(scratch, ["init", "-q", "--template="]);
    return await checkIgnore(
      scratch,
      [
        "-c",
        `core.excludesFile=${NodePath.join(source, INCLUDE_FILE)}`,
        "-c",
        `core.ignoreCase=${ignoreCase}`,
      ],
      entries,
    );
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

async function sourceIgnoresCase(source) {
  try {
    return (await git(source, ["config", "--type=bool", "core.ignoreCase"])).trim() === "true";
  } catch {
    return false;
  }
}

function parsePatterns(contents) {
  return contents
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("!"));
}

function searchedPathInside(pattern, rawDirectory, ignoreCase) {
  const fold = (text) =>
    ignoreCase ? text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase()) : text;
  const path = fold(pattern.replace(/^\//, ""));
  const directory = fold(rawDirectory);
  const depth = (text) => text.replace(/\/$/, "").split("/").length;
  if (depth(path) < 2) return null;
  if (!path.includes("**") && depth(directory) >= depth(path)) return null;
  const globAt = path.search(/[*?[\\]/);
  const literal = globAt === -1 ? path : path.slice(0, globAt);
  if (!literal.startsWith(directory) && !directory.startsWith(literal)) return null;
  const searched = globAt === -1 ? literal : literal.slice(0, literal.lastIndexOf("/") + 1);
  return searched.length > directory.length ? searched : directory;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const worktree = process.env.T3CODE_WORKTREE_PATH ?? process.argv[2] ?? process.cwd();
  const source = process.env.T3CODE_PROJECT_ROOT ?? (await mainCheckout(worktree));
  if (NodePath.resolve(source) === NodePath.resolve(worktree)) {
    console.log("worktree-include: Quelle und Ziel sind gleich, nichts zu kopieren.");
  } else {
    const result = await copyWorktreeIncludes(worktree, source);
    console.log(
      result.kind === "no-include-file"
        ? "worktree-include: keine .worktreeinclude im Projekt."
        : `worktree-include: ${result.copied.length} kopiert, ${result.skipped.length} übersprungen.`,
    );
  }
}
