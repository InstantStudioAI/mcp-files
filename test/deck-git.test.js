import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../src/index.js", import.meta.url));
const origin = "https://pilot.example.org";
const skip = process.platform === "win32";

async function helper(t, host = origin) {
  const home = await mkdtemp("/tmp/files-git-");
  const env = { PATH: process.env.PATH, HOME: home, INSTANTSTUDIO_DECKS_ORIGIN: host, INSTANTSTUDIO_FILES_ALLOWED_HOSTS: "pilot.example.org" };
  const proc = spawn(process.execPath, [server], { env });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const socket = join(home, ".cache", "instantstudio-files", "git.sock");
  const run = (op, input) => spawnSync("git", ["credential-cache", "--socket=" + socket, op],
    { input, env, encoding: "utf8", timeout: 5000 });
  t.after(async () => {
    proc.stdin.end();
    run("exit");
    await rm(home, { recursive: true, force: true });
  });
  let id = 0;
  async function rpc(method, params = {}) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false);
    return JSON.parse(line.value).result;
  }
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
  return { rpc, call, run, home };
}

test("Git tools require explicit opt-in and an exact secure origin", { skip }, async (t) => {
  for (const host of ["", "http://pilot.example.org", "https://user@pilot.example.org", origin + "/path"]) {
    const { call, rpc } = await helper(t, host);
    if (!host) assert.deepEqual((await rpc("tools/list")).tools.map((x) => x.name), ["upload_file"]);
    assert.equal((await call("deck_git_prepare")).isError, true);
  }
});

test("only a matching fresh challenge can populate the private, path-scoped Git cache", { skip }, async (t) => {
  const { call, rpc, run, home } = await helper(t);
  assert.deepEqual((await rpc("tools/list")).tools.map((x) => x.name), ["upload_file", "deck_git_prepare", "deck_git_connect"]);
  const prepare = await call("deck_git_prepare");
  const { challenge } = prepare.structuredContent;
  assert.deepEqual(Object.keys(prepare.structuredContent), ["challenge"]);
  assert.match(challenge, /^[a-f0-9]{64}$/);
  const params = {
    challenge, team_id: 42, username: "decks-19",
    remote_url: origin + "/deck-git/42/drafts.git", expires_at: new Date(Date.now() + 60000).toISOString()
  };
  for (const change of [
    { challenge: "a".repeat(64) }, { team_id: 43 }, { remote_url: params.remote_url + "?url=fake" },
    { remote_url: params.remote_url.replace("pilot.", "other.") },
    { username: "decks-19\nhost=other.example.org" }, { expires_at: new Date(0).toISOString() }
  ]) {
    assert.equal((await call("deck_git_connect", { ...params, ...change })).isError, true);
  }
  const result = await call("deck_git_connect", params);
  assert.equal(result.isError, false);
  assert.equal((await call("deck_git_connect", params)).isError, true);
  assert.equal(result.structuredContent.drafts, "decks/<portfolio-uuid>/<deck-uuid>.html");
  assert.equal(result.structuredContent.preview_url, origin + "/decks/<deck-uuid>/preview");
  assert.match(result.structuredContent.instructions, /deck_resolve\(url\).*draft_path.*revision_url/);
  assert.match(result.structuredContent.clone_command, /credential.useHttpPath=true/);
  assert.match(result.structuredContent.clone_command, /http.followRedirects=false/);
  const get = (team) => run("get", "protocol=https\nhost=pilot.example.org\npath=deck-git/" + team + "/drafts.git\nusername=decks-19\n\n").stdout;
  assert.equal(get(43), "");
  const password = get(42).match(/^password=(.+)$/m)?.[1];
  assert.ok(password);
  assert.ok(createHash("sha256").update(password).digest("hex") === challenge);
  assert.ok(!JSON.stringify([prepare, result]).includes(password));
  assert.deepEqual(await readdir(join(home, ".cache", "instantstudio-files")), ["git.sock"]);
});
