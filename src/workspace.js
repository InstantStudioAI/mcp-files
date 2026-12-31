import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkApproval, privateDirectory } from "./project.js";
import { ToolError } from "./lib.js";

const exec = promisify(execFile);
const commitId = /^[0-9a-f]{40}$/;

export const pushTool = {
  name: "deck_git_push",
  description: "Push the reviewed local commit from the connected workspace to the team's private drafts. Supply the full git rev-parse HEAD after checking the one-file diff. Never publishes.",
  inputSchema: { type: "object", properties: { commit: { type: "string", pattern: "^[0-9a-f]{40}$" } },
    required: ["commit"], additionalProperties: false }
};

// No shell, caller-provided paths, hooks, interactive prompts or inherited Git
// configuration. Run network operations only against the enrolled repository.
async function git(cwd, ...args) {
  const env = { PATH: process.env.PATH, HOME: homedir(), GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: "https:http", LC_ALL: "C" };
  try {
    const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, timeout: 60000 });
    return stdout.trimEnd();
  } catch {
    throw new ToolError("Git " + args[0] + " failed. Check local work and reconnect. Verify remote state before retrying a push.");
  }
}

async function configHash(profile) {
  await privateDirectory(profile.repo);
  const dir = join(profile.repo, ".git");
  const config = join(dir, "config");
  if (!(await lstat(dir)).isDirectory() || !(await lstat(config)).isFile()) throw new ToolError("Invalid workspace.");
  return createHash("sha256").update(await readFile(config)).digest("hex");
}

async function verify(profile) {
  await checkApproval(profile);
  const expected = await readFile(profile.approval + ".config", "utf8").catch(() => null);
  if (!expected || expected !== await configHash(profile)) {
    throw new ToolError("The local Git configuration changed. Review this workspace before reconnecting.");
  }
  if (await git(profile.repo, "symbolic-ref", "HEAD") !== "refs/heads/main") {
    throw new ToolError("Preserve the local branch and return to main before reconnecting.");
  }
}

export async function sync(profile, connection, options) {
  await checkApproval(profile);
  const cwd = profile.repo;
  let status;
  const exists = await lstat(cwd).catch(e => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!exists) {
    const temp = await mkdtemp(join(profile.root, ".clone-"));
    try {
      await git(profile.root, "clone", "--template=", "--single-branch", "--no-tags",
        ...options.flatMap(s => ["--config", s]), "--", profile.remote, temp);
      await checkApproval(profile);
      await rename(temp, cwd);
      await writeFile(profile.approval + ".config", await configHash(profile), { mode: 0o600, flag: "wx" });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
    status = "cloned";
  } else {
    await verify(profile);
    await git(cwd, "fetch", "origin", "main");
    const [ahead, behind] = (await git(cwd, "rev-list", "--left-right", "--count", "HEAD...origin/main")).split(/\s+/).map(Number);
    if (await git(cwd, "status", "--porcelain")) status = "local_changes";
    else if (ahead) status = behind ? "diverged" : "unpushed";
    else if (behind) {
      await git(cwd, "merge", "--ff-only", "origin/main");
      status = "updated";
    } else status = "current";
  }
  return { directory: cwd, status, team_id: connection.team_id, expires_at: connection.expires_at,
    preview_url: profile.origin + "/decks/<deck-uuid>/preview",
    instructions: "Use native Git here. Preserve local changes and unpushed commits. Check draft_path and source_sha256 against deck_resolve before editing clean main. Review the diff and commit one requested HTML file. Use deck_git_push(commit) with the reviewed HEAD. Resolve and verify the saved preview. Publishing needs separate approval." };
}

export async function push(profile, commit) {
  if (typeof commit !== "string" || !commitId.test(commit)) throw new ToolError("Provide the full reviewed commit ID.");
  await verify(profile);
  const cwd = profile.repo;
  const parent = await git(cwd, "rev-parse", "origin/main");
  if (await git(cwd, "status", "--porcelain") ||
      await git(cwd, "rev-list", "--parents", "-1", "HEAD") !== commit + " " + parent) {
    throw new ToolError("Expected clean main with one reviewed commit. Check status and reconnect.");
  }
  const change = await git(cwd, "diff-tree", "--no-commit-id", "--no-renames", "--name-status", "-r", "-z", parent, commit);
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  if (!new RegExp("^[AM]\\x00decks/" + uuid + "/" + uuid + "\\.html\\x00$").test(change)) {
    throw new ToolError("Only one added or modified presentation HTML file may be pushed.");
  }
  await git(cwd, "push", "origin", commit + ":refs/heads/main");
  return { commit, draft_path: change.slice(2, -1), instructions: "Draft only. Resolve preview_url and check the saved source_sha256." };
}
