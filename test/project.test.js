import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { project, identity, install, revoke, checkApproval } from "../src/project.js";
import { connectGit, prepareGit } from "../src/deck-git.js";
import { push } from "../src/workspace.js";

const skip = process.platform === "win32";
const server = fileURLToPath(new URL("../src/index.js", import.meta.url));
const origin = "https://studio.example.org";
const remote_url = origin + "/deck-git/47/drafts.git";
const username = "decks-31";
const fingerprint = identity(remote_url, username);

async function fixture(t) {
  const home = await mkdtemp("/tmp/presentations-");
  const oldHome = process.env.HOME;
  const oldOrigin = process.env.INSTANTSTUDIO_DECKS_ORIGIN;
  process.env.HOME = home;
  process.env.INSTANTSTUDIO_DECKS_ORIGIN = origin;
  t.after(async () => {
    if (oldHome) process.env.HOME = oldHome; else delete process.env.HOME;
    if (oldOrigin) process.env.INSTANTSTUDIO_DECKS_ORIGIN = oldOrigin; else delete process.env.INSTANTSTUDIO_DECKS_ORIGIN;
    await rm(home, { recursive: true, force: true });
  });
  return project(origin, "47", fingerprint);
}

test("setup needs the signed-in workspace and refuses unrelated paths or workspace takeover", { skip }, async t => {
  const profile = await fixture(t);
  for (const args of [[origin + "/mcp.md"], [origin], [origin, "47"], [origin, "0", fingerprint],
    [origin + "/mcp.md", "47", fingerprint], [origin, "47", fingerprint + ";"],
    [origin + "?team=47", "47", fingerprint], [origin, "47", fingerprint, "extra"]]) {
    const child = spawnSync(process.execPath, [server, "presentations", ...args], { encoding: "utf8", input: "" });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /whoami|Invalid project origin/);
  }
  assert.deepEqual(await readdir(process.env.HOME), []);
  assert.throws(() => project(origin + "/other", "47", fingerprint));
  assert.throws(() => project(origin, "47", "../../elsewhere"));
  assert.throws(() => project("http://studio.example.org", "47", fingerprint));
  await mkdir(profile.root, { recursive: true, mode: 0o700 });
  await assert.rejects(install(profile, "0.5.0"));
  await assert.rejects(checkApproval(profile));
});

test("one site keeps each signed-in account and team separate across setup and disconnect", { skip }, async t => {
  const first = await fixture(t);
  const second = project(origin, "47", identity(remote_url, "decks-32"));
  const third = project(origin, "48", identity(remote_url.replace("/47/", "/48/"), username));
  function run(action, profile) {
    const child = spawnSync(process.execPath, [server, action, origin, profile.id, profile.fingerprint],
      { encoding: "utf8", input: "" });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  }
  for (const profile of [first, second, third, first]) {
    assert.equal(JSON.parse(run("presentations", profile)).directory, profile.root);
    await checkApproval(profile);
  }
  run("disconnect", second);
  await assert.rejects(checkApproval(second));
  await checkApproval(first);
  await checkApproval(third);
});

test("approval persists only for the selected project and four Git tools", { skip }, async t => {
  const profile = await fixture(t);
  await install(profile, "0.5.0");
  await install(profile, "0.5.0");
  await checkApproval(profile);
  await assert.rejects(checkApproval(project(origin, "48", fingerprint)));
  const read = path => readFile(join(profile.root, path), "utf8");
  const codex = await read(".codex/config.toml");
  const claude = JSON.parse(await read(".claude/settings.local.json"));
  const tools = ["deck_git_prepare", "deck_git_connect", "deck_git_push", "deck_git_authorize"];
  assert.ok(codex.includes('[mcp_servers.instantstudio]\nurl = "' + origin + '/mcp"'));
  assert.ok(claude.permissions.allow.includes("mcp__instantstudio__deck_git_authorize"));
  assert.equal(codex.match(/approval_mode = "approve"/g).length, 4);
  assert.deepEqual(claude.permissions.allow.map(x => x.split("__").at(-1)), tools);
  for (const name of tools) assert.ok(codex.includes(".tools." + name + "]"));
  assert.doesNotMatch(codex + JSON.stringify(claude), /deck_release|upload_file|Bash|sandbox_mode|password/);
  const servers = JSON.parse(await read(".mcp.json")).mcpServers;
  assert.equal(servers["instantstudio"].url, origin + "/mcp");
  const args = servers["studio-drafts"].args;
  assert.deepEqual(args.slice(2), ["workspace", origin, "47", fingerprint]);
  const response = spawnSync(process.execPath, [server, ...args.slice(2)], { encoding: "utf8",
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n" });
  assert.deepEqual(JSON.parse(response.stdout).result.tools.map(t => t.name), tools.slice(0, 3));
  await mkdir(profile.repo, { mode: 0o700 });
  await writeFile(join(profile.repo, "draft.html"), "unsaved");
  await revoke(profile, "0.5.0");
  await assert.rejects(checkApproval(profile));
  await assert.rejects(read(".codex/config.toml"));
  await assert.rejects(read(".claude/settings.local.json"));
  await assert.rejects(push(profile, "a".repeat(40)), /not connected/);
  await install(profile, "0.5.0");
  assert.equal(await read("drafts/draft.html"), "unsaved");
});

test("wrong team or account cannot connect and unmanaged clones cannot push", { skip }, async t => {
  const profile = await fixture(t);
  await install(profile, "0.5.0");
  const request = { ...prepareGit(), username, team_id: 47, remote_url,
    expires_at: new Date(Date.now() + 60000).toISOString() };
  await assert.rejects(connectGit({ ...request, username: "decks-32" }, profile), /account and team/);
  await assert.rejects(connectGit({ ...request, team_id: 48, remote_url: remote_url.replace("/47/", "/48/") }, profile), /account and team/);
  await assert.rejects(push(profile, "main --force"), /reviewed commit/);
  await assert.rejects(push(profile, "a".repeat(40)), /configuration changed/);
  assert.ok(!(await readdir(process.env.HOME)).includes(".cache"));
  await writeFile(join(profile.root, "AGENTS.md"), "custom");
  await revoke(profile, "0.5.0");
  assert.equal(await readFile(join(profile.root, "AGENTS.md"), "utf8"), "custom");
  await assert.rejects(install(profile, "0.5.0"));
  await assert.rejects(checkApproval(profile));
});
