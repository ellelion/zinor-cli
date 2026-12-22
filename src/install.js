import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// How other programs should call this CLI: a stable `npx` when run from the
// npx cache, else the absolute path of this checkout.
export function selfCommand() {
  const script = fileURLToPath(new URL("../bin/channelion.js", import.meta.url));
  if (script.includes(`${path.sep}_npx${path.sep}`)) return { command: "npx", args: ["-y", "zinor-cli"] };
  return { command: process.execPath, args: [script] };
}

const q = (s) => (/[^\w@%+=:,./-]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s);

const HOOK_EVENTS = [
  { event: "SessionStart" },
  { event: "UserPromptSubmit" },
  { event: "PostToolUse", matcher: "*" },
  { event: "Stop" },
];

export function installClaude({ scope = "project", rooms, cwd = process.cwd() }) {
  const self = selfCommand();
  const base = [self.command, ...self.args].map(q).join(" ");
  const file =
    scope === "user"
      ? path.join(os.homedir(), ".claude", "settings.json")
      : path.join(cwd, ".claude", scope === "local" ? "settings.local.json" : "settings.json");
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  settings.hooks ||= {};
  for (const { event, matcher } of HOOK_EVENTS) {
    const list = (settings.hooks[event] ||= []);
    // Drop an older channelion hook, then add the current one.
    for (const group of list) group.hooks = (group.hooks || []).filter((h) => !/channelion(\.js)?['"]?\s.*\bhook\b/.test(h.command || ""));
    settings.hooks[event] = list.filter((g) => g.hooks.length);
    settings.hooks[event].push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command: `${base} hook --event ${event}`, timeout: 10 }],
    });
  }
  if (rooms?.length) {
    settings.env ||= {};
    settings.env.CHANNELION_ROOMS = rooms.join(",");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");

  let mcp = "skipped";
  const mcpArgs = ["mcp", "add", "--scope", scope === "user" ? "user" : scope === "local" ? "local" : "project", "channelion", "--", self.command, ...self.args, "mcp"];
  try {
    try {
      execFileSync("claude", ["mcp", "remove", "--scope", mcpArgs[3], "channelion"], { stdio: "ignore", cwd });
    } catch {}
    execFileSync("claude", mcpArgs, { stdio: "ignore", cwd });
    mcp = "added";
  } catch {
    mcp = `not added. Run: claude ${mcpArgs.map(q).join(" ")}`;
  }
  return { settingsFile: file, mcp };
}

export function installCodex() {
  const self = selfCommand();
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
  let toml = "";
  try {
    toml = fs.readFileSync(file, "utf8");
  } catch {}
  if (/^\[mcp_servers\.channelion\]/m.test(toml)) return { configFile: file, changed: false };
  const block = `\n[mcp_servers.channelion]\ncommand = ${JSON.stringify(self.command)}\nargs = ${JSON.stringify([...self.args, "mcp"])}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, block);
  return { configFile: file, changed: true };
}
