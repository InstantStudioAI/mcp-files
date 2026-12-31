#!/usr/bin/env node
// Local uploads, plus optional draft-only Git access for the Decks pilot.
// Git verifiers are ephemeral and never travel over the MCP channel.
//
// Deliberately zero-dependency: the MCP stdio transport is newline-delimited
// JSON-RPC 2.0, and the surface we need (initialize / tools/list / tools/call /
// ping) is small and stable. Keeping the dependency tree empty keeps this
// npx-distributed, filesystem-touching helper auditable and its cold start fast.

import { connectGit, prepareGit, deckGitTools } from "./deck-git.js";
import { project, projectFromLink, setup, checkApproval } from "./project.js";
import { pushTool, push } from "./workspace.js";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { uploadFile, hostAllowlistConfigured, ToolError } from "./lib.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SERVER_INFO = { name: "instantstudio-files", version };
// Echoed back to the client on initialize; used only if the client omits its own.
const FALLBACK_PROTOCOL = "2025-06-18";

const [action, ...params] = process.argv.slice(2);
let profile;
if (["presentations", "disconnect", "workspace"].includes(action)) {
  try {
    if (action !== "workspace") {
      if (params.length !== 1) throw new ToolError("Use the link from the user's Presentations prompt.");
      await setup(projectFromLink(params[0]), version, action === "disconnect");
      process.exit(0);
    }
    if (params.length !== 3) throw new ToolError("Use the approved Presentations project.");
    profile = project(...params);
    await checkApproval(profile);
    process.env.INSTANTSTUDIO_DECKS_ORIGIN = profile.origin;
  } catch (e) {
    console.error(e instanceof ToolError ? e.message : "Could not open this project. Check the directory and permissions.");
    process.exit(1);
  }
}

// One-time hardening advisory (stderr only — never the protocol channel on stdout).
if (!profile && !hostAllowlistConfigured()) {
  process.stderr.write(
    "[instantstudio-files] no INSTANTSTUDIO_FILES_ALLOWED_HOSTS set — uploading only to https URLs (or " +
    "localhost). Set it to pin the allowed upload host(s) for stronger protection.\n"
  );
}

const deckGitEnabled = Boolean(process.env.INSTANTSTUDIO_DECKS_ORIGIN);
const TOOLS = profile ? [
  deckGitTools[0], { ...deckGitTools[1], description: "Connect the enrolled account and team. Clone the private team history once or fetch and fast-forward a clean checkout. Preserve local work." },
  pushTool
] : [
  {
    name: "upload_file",
    description:
      "Upload a LOCAL file to InstantStudio: PUT its bytes to the `upload_url` that asset_upload returned. " +
      "Returns { asset_id, byte_size, mime_type }: put asset_id into image slots (app_run, the typed app tools, " +
      "draft_update) or canvas fields. No hashing or headers needed; the server derives size/type from the bytes. " +
      "Also pass the `lookup_url` when asset_upload returned one: the file is then hashed locally and the server " +
      "is asked whether this team already holds those bytes — a hit returns the existing asset_id (reused: true) " +
      "without spending bandwidth on the upload.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to the local file to upload." },
        upload_url: { type: "string", description: "The upload_url from asset_upload." },
        lookup_url: {
          type: "string",
          description: "The lookup_url from asset_upload, when it returned one. Optional: enables the " +
            "duplicate preflight (hash locally, skip the PUT when the team already has these bytes)."
        }
      },
      required: ["path", "upload_url"]
    }
  },
  ...(deckGitEnabled ? deckGitTools : [])
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function runTool(name, args) {
  if (profile) {
    await checkApproval(profile);
    if (!TOOLS.some(t => t.name === name)) throw new ToolError("Unknown workspace tool.");
    if (name === "deck_git_push") return push(profile, args.commit);
  }
  if (deckGitEnabled && name === "deck_git_prepare") return prepareGit();
  if (deckGitEnabled && name === "deck_git_connect") return connectGit(args, profile);
  switch (name) {
    case "upload_file":
      return uploadFile(args?.path, args?.upload_url, args?.lookup_url);
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}

async function handleToolCall(id, params) {
  try {
    const result = await runTool(params?.name, params?.arguments || {});
    // MCP tool results are result-level; a tool failure is isError:true, not a
    // JSON-RPC error.
    reply(id, {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      isError: false
    });
  } catch (e) {
    const isExpected = e instanceof ToolError;
    if (!isExpected) process.stderr.write(`[instantstudio-files] ${e?.stack || e}\n`);
    reply(id, {
      content: [{ type: "text", text: isExpected ? e.message : "The tool failed to execute." }],
      isError: true
    });
  }
}

async function handle(message) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: params?.protocolVersion || FALLBACK_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS });
    case "tools/call":
      return handleToolCall(id, params);
    default:
      // Notifications (no id, e.g. notifications/initialized) get no response;
      // unknown requests get a JSON-RPC "method not found".
      if (method?.startsWith("notifications/")) return;
      if (id !== undefined && id !== null) replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return; // ignore anything that isn't a JSON-RPC line
  }

  Promise.resolve(handle(message)).catch((e) => {
    process.stderr.write(`[instantstudio-files] handler error: ${e?.stack || e}\n`);
  });
});

// Observability only — does NOT change behavior. A stdio MCP server is shut down
// by the client closing its stdin (the spec's terminate signal), at which point
// this process exits once any in-flight call drains. We log that transition so a
// teardown is unambiguous in the client's captured stderr (e.g. mcp-stderr.log)
// instead of looking like a silent death. No process.exit(): letting the loop
// drain naturally preserves completion of an upload that was in flight at EOF.
rl.on("close", () => {
  process.stderr.write("[instantstudio-files] stdin closed by client; exiting after any in-flight call drains\n");
});
