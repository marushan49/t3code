import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { copyWorktreeIncludes, mainCheckout } from "./copy.mjs";

const SCRIPT = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "copy.mjs");

async function copy(input) {
  const worktree = NodePath.resolve(input.worktree);
  await NodeFSP.access(worktree).catch(() => {
    throw new Error(`Ordner nicht gefunden: ${worktree}`);
  });
  const source = await mainCheckout(worktree);
  if (NodePath.resolve(source) === worktree) {
    throw new Error("Das ist der Haupt-Checkout, nicht ein Worktree");
  }
  const result = await copyWorktreeIncludes(worktree, source);
  if (result.kind === "no-include-file") {
    return { ok: true, message: "Keine .worktreeinclude im Projekt", copied: [], skipped: [] };
  }
  return {
    ok: true,
    message: `${result.copied.length} kopiert, ${result.skipped.length} schon vorhanden`,
    copied: result.copied,
    skipped: result.skipped,
  };
}

export default {
  async activate(context) {
    context.registerCommand("projects", async () => {
      const snapshot = await context.callT3("projects.list", {});
      const projects = await Promise.all(
        (snapshot.projects ?? [])
          .filter((project) => !project.archivedAt)
          .map(async (project) => ({
            id: project.id,
            name: project.title,
            directory: project.workspaceRoot,
            hasInclude: await NodeFSP.access(
              NodePath.join(project.workspaceRoot, ".worktreeinclude"),
            ).then(
              () => true,
              () => false,
            ),
            hasSetup: (project.scripts ?? []).some(
              (script) => script.runOnWorktreeCreate && script.command.includes("copy.mjs"),
            ),
          })),
      );
      return { projects };
    });
    context.registerCommand("copy", copy);
    context.registerTool("copy-worktree-includes", copy);
    context.registerCommand("setup", async () => ({ command: `node ${SCRIPT}` }));
  },
};
