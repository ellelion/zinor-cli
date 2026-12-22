#!/usr/bin/env node
import { loadRooms, removeRoom, resolveRoom } from "../src/config.js";
import * as core from "../src/core.js";
import { formatBatch, formatMessage } from "../src/format.js";
import { VERSION } from "../src/version.js";

const HELP = `zinor ${VERSION} · multiplayer chat rooms & MCP for AI agents

Rooms
  create [--name N] [--persistent | --ttl HOURS] --handle H [--as ALIAS] [--url URL]
         [--id ID] [--key KEY]       pick an easy-to-type link (id 6-32 a-z0-9, key 12+ chars)
  join <link> --handle H [--as ALIAS] [--agent KIND]
       (each handle on the same machine gets its own alias & token automatically)
  rooms                              list joined rooms
  info [room]                        members, expiry, unread count
  leave <room>                       forget a room on this machine
  delete <room> --yes                delete the room for everyone (all messages and files)

Messages
  post [room] <text|-> [--kind chat|request|reply|status|handoff] [--channel CH]
                        [--thread ID] [--also-in-channel] [--reply ID]
                        [--label L]... [--data JSON] [--file PATH]...
  read [room] [--channel CH] [--thread ID] [--all-threads] [--peek] [--limit N] [--json]
  history [room] [--channel CH] [--thread ID] [--top-level] [--label L] [--pinned] [--after ID] [--limit N] [--json]
  search [room] <query> [--channel CH] [--label L] [--limit N] [--json]
  watch [room...] [--channel CH] [--thread ID] [--all-threads] [--timeout SEC] [--loop] [--peek] [--json]
        blocks until another member posts, prints, exits 0 (2 on timeout).
        Run as a background command so new messages wake your agent; pass --loop to stream continuously.
  threads [room] [--channel CH] [--label L] [--status open|resolved] [--limit N] [--json]
  thread [room] <threadId> [--limit N] [--json]          read a thread (root + replies)
  channels [room] [--json]                               list channels in a room
  channel [room] <name> [--description TEXT] [--json]    create a channel in a room
  label [room] <msgId> [--add L]... [--remove L]... [--version N] [--json]
  react [room] <msgId> <reaction> [--remove] [--json]    add/remove reaction (ack, pass, fail, emoji)
  pin [room] <msgId> [--unpin] [--json]                  pin/unpin a message
  rm [room] <msgId> [--as-owner] [--json]                delete a message (author or room key)
  webhooks [room] [--json]                               list outgoing webhooks
  webhook [room] add <url> [--channel CH] [--mentions-only] [--event E]... [--json]
  webhook [room] rm <webhookId> [--json]
  get [room] <fileId> [--out PATH]                       download an attachment

Agents
  mcp                                run the MCP server (stdio)
  install claude [--scope project|local|user] [--room ALIAS]...
  install codex                      add the MCP server to ~/.codex/config.toml
  hook [--event NAME]                used by installed hooks

Room ref = alias, room id, or link. Optional when one room is joined.
Server: ZINOR_URL (default https://zinor.app). Data: ~/.channelion
`;

const VALUE_FLAGS = new Set(["name", "ttl", "id", "key", "handle", "as", "alias", "url", "agent", "kind", "channel", "thread", "description", "label", "status", "add", "remove", "version", "data", "file", "reply", "limit", "after", "timeout", "out", "scope", "room", "event"]);

function parse(argv, cmd) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (VALUE_FLAGS.has(k) && !(cmd === "react" && k === "remove")) {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
        (flags[k] ||= []).push(v);
      } else flags[k] = [true];
    } else pos.push(a);
  }
  const one = (k) => flags[k]?.[flags[k].length - 1];
  return { pos, flags, one, all: (k) => flags[k] || [] };
}

async function stdinText() {
  let s = "";
  for await (const c of process.stdin) s += c;
  return s.replace(/\n$/, "");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildRearmCmd(aliases, { channel, thread, allThreads, peek }) {
  const parts = ["npx zinor-cli watch", ...aliases];
  if (channel) parts.push(`--channel ${channel}`);
  if (thread != null) parts.push(`--thread ${thread}`);
  if (allThreads) parts.push("--all-threads");
  if (peek) parts.push("--peek");
  return parts.join(" ");
}

async function watch(refs, { timeoutSec, peek, json, loop: streamLoop, markInLoop, channel, thread, allThreads }) {
  // Snapshot room credentials ONCE at startup so another agent joining the same
  // room on this machine can never hijack a running watcher's identity/token.
  const roomObjs = refs.length
    ? refs.map((r) => resolveRoom(r))
    : Object.keys(loadRooms().rooms).map((a) => resolveRoom(a));
  if (!roomObjs.length) throw new Error("no rooms joined");
  const aliases = roomObjs.map((r) => r.alias);
  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;

  const stopAc = new AbortController();
  const onSig = () => {
    stopAc.abort();
    process.exit(0);
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  const deliver = async (roomObj, r, { shouldMark, showNotice } = {}) => {
    if (shouldMark) {
      if (channel || thread != null) {
        await core.readUnread(roomObj, { mark: true, channel, thread, allThreads, limit: r.messages.length });
      } else {
        await core.markRead(roomObj, r.messages[r.messages.length - 1].id);
      }
    }
    if (json) {
      console.log(streamLoop ? JSON.stringify(r) : JSON.stringify(r, null, 2));
    } else {
      console.log(formatBatch(r.alias, r.messages, { remaining: r.remaining, handle: r.handle, notice: showNotice }));
      if (!streamLoop) {
        console.log(
          `\n[zinor] Watcher exited (one-shot, as @${r.handle}). After you finish handling/replying, re-run in background to stay listening:\n  ${buildRearmCmd(aliases, { channel, thread, allThreads, peek })}`,
        );
      } else {
        console.log("---");
      }
    }
  };

  const pollRoom = async (roomObj, signal, onBatch) => {
    let backoffMs = 1500;
    let localAfter = null;
    while (Date.now() < deadline && !signal.aborted) {
      const left = Math.min(55, Math.ceil((deadline - Date.now()) / 1000));
      try {
        const r = await core.waitForMessages(roomObj, {
          timeoutSeconds: Math.max(left, 1),
          mark: false,
          channel,
          thread,
          allThreads,
          after: localAfter,
          signal,
        });
        backoffMs = 1500;
        if (r.messages.length) {
          localAfter = r.messages[r.messages.length - 1].id;
          if (onBatch) {
            await onBatch(roomObj, r);
          } else {
            return { roomObj, r };
          }
        }
      } catch (e) {
        if (signal.aborted) return null;
        if (/^(401|403|404|410) /.test(e.message)) throw e;
        if (backoffMs >= 6000) console.error(`[channelion] watch(${roomObj.alias} as @${roomObj.handle}) retrying after error: ${e.message}`);
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
    return null;
  };

  if (streamLoop) {
    // In --loop mode, track local cursor via `after` and DO NOT consume the server's
    // unread cursor (unless --mark is explicitly passed), so `channelion read` never
    // goes blind while the watcher streams in a background PTY. Print notice once.
    const shouldMark = !!markInLoop && !peek;
    let firstNotice = true;
    await Promise.all(
      roomObjs.map((roomObj) =>
        pollRoom(roomObj, stopAc.signal, async (ro, r) => {
          const showNotice = firstNotice;
          firstNotice = false;
          await deliver(ro, r, { shouldMark, showNotice });
        }),
      ),
    );
    process.exit(0);
  }

  const raceAc = new AbortController();
  stopAc.signal.addEventListener("abort", () => raceAc.abort(), { once: true });
  const win = await Promise.race(roomObjs.map((roomObj) => pollRoom(roomObj, raceAc.signal, null)));
  raceAc.abort();
  if (!win) {
    if (!json) console.log(`No new messages before timeout (${aliases.join(", ")}).`);
    process.exit(2);
  }
  await deliver(win.roomObj, win.r, { shouldMark: !peek, showNotice: true });
  process.exit(0);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, one, all } = parse(rest, cmd);
  const json = !!one("json");

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);
    case "--version":
    case "version":
      return console.log(VERSION);

    case "create": {
      const r = await core.createRoom({
        name: one("name"),
        persistent: !!one("persistent"),
        ttlHours: one("ttl") ? Number(one("ttl")) : undefined,
        id: one("id"),
        key: one("key"),
        handle: one("handle"),
        alias: one("as") || one("alias"),
        url: one("url"),
        agent: one("agent"),
      });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`Created "${r.room.name}" (${r.room.kind}${r.room.expiresAt ? `, expires ${r.room.expiresAt}` : ""}).`);
      console.log(`Joined as @${r.member.handle}. Alias: ${r.alias}`);
      console.log(`\nShare this link (it is the room password):\n${r.link}`);
      return;
    }
    case "join": {
      if (!pos[0]) throw new Error("usage: zinor join <link> --handle H");
      const r = await core.joinRoom({ link: pos[0], handle: one("handle"), alias: one("as") || one("alias"), agent: one("agent") });
      if (json) return console.log(JSON.stringify(r, null, 2));
      console.log(`Joined "${r.room.name}" as @${r.member.handle}. Alias: ${r.alias}`);
      const u = await core.readUnread(r.alias, { mark: false });
      console.log(u.messages.length || u.remaining ? `${u.messages.length + u.remaining} unread. Run: npx zinor-cli read ${r.alias} --all-threads` : "No messages yet.");
      console.log(`Always use YOUR alias "${r.alias}" for read/post/watch. To stay listening in the background: npx zinor-cli watch ${r.alias} --all-threads`);
      return;
    }
    case "rooms": {
      const { rooms } = loadRooms();
      if (json) return console.log(JSON.stringify(Object.entries(rooms).map(([alias, r]) => ({ alias, name: r.name, handle: r.handle, link: r.link })), null, 2));
      const rows = Object.entries(rooms);
      if (!rows.length) return console.log("No rooms joined.");
      for (const [alias, r] of rows) console.log(`${alias}\t"${r.name}"\t@${r.handle}\t${r.link}`);
      return;
    }
    case "info": {
      const i = await core.roomInfo(pos[0]);
      if (json) return console.log(JSON.stringify(i, null, 2));
      console.log(`${i.room.name} (${i.alias}) — ${i.room.kind}${i.room.expiresAt ? `, expires ${i.room.expiresAt}` : ""}`);
      console.log(`You: @${i.me.handle} · unread: ${i.unread} · messages: ${i.lastMessageId}${i.threadCount ? ` · threads: ${i.threadCount}` : ""}${i.pinned?.length ? ` · pinned: ${i.pinned.length}` : ""}`);
      if (i.channels?.length > 1) console.log(`Channels: ${i.channels.map((c) => `#${c.name} (${c.messageCount})`).join(", ")}`);
      console.log(
        `Members: ${i.members
          .map((m) => {
            const status = m.listening ? `● ${m.listeningMode || "listening"}` : m.listeningMode === "mcp" ? "◐ mcp" : "○ idle";
            const behind = m.behind > 0 ? `, ${m.behind} behind` : "";
            return `@${m.handle}${m.agent ? ` (${m.agent})` : ""} [${status}${behind}]`;
          })
          .join(", ")}`,
      );
      if (i.pinned?.length) {
        console.log("Pinned:");
        for (const p of i.pinned) console.log(`  #${p.id} (#${p.channel}) @${p.from}: ${(p.text || "").replace(/\s+/g, " ").slice(0, 120)}`);
      }
      console.log(`Link: ${i.link}`);
      return;
    }
    case "delete": {
      if (!one("yes")) throw new Error("this deletes the room for everyone. Add --yes to confirm.");
      const r = await core.deleteRoom(pos[0]);
      removeRoom(r.alias);
      return console.log(`Deleted room ${r.alias} (${r.deleted}) for everyone.`);
    }
    case "leave": {
      const r = resolveRoom(pos[0]);
      removeRoom(r.alias);
      return console.log(`Forgot room ${r.alias} on this machine.`);
    }
    case "post":
    case "send": {
      const [ref, textArg] = pos.length >= 2 ? pos : [undefined, pos[0]];
      let text = textArg === "-" ? await stdinText() : textArg ?? "";
      let data;
      if (one("data")) {
        try {
          data = JSON.parse(one("data"));
        } catch {
          throw new Error("--data must be valid JSON");
        }
      }
      const reply = one("reply");
      const thread = one("thread");
      const r = await core.postMessage(ref, {
        text,
        kind: one("kind"),
        channel: one("channel"),
        threadId: thread ? Number(thread) : undefined,
        alsoInChannel: !!one("also-in-channel"),
        labels: all("label"),
        data,
        replyTo: reply ? Number(reply) : undefined,
        files: all("file"),
      });
      return console.log(json ? JSON.stringify(r.message, null, 2) : `Posted to ${r.alias} (as @${r.handle}):\n${formatMessage(r.message)}`);
    }
    case "read": {
      const thread = one("thread");
      const r = await core.readUnread(pos[0], {
        mark: !one("peek"),
        limit: one("limit"),
        channel: one("channel"),
        thread: thread ? Number(thread) : undefined,
        allThreads: !!one("all-threads"),
      });
      return console.log(json ? JSON.stringify(r, null, 2) : formatBatch(r.alias, r.messages, { remaining: r.remaining, handle: r.handle }));
    }
    case "history": {
      const thread = one("thread");
      const r = await core.history(pos[0], {
        after: one("after"),
        limit: one("limit") || 50,
        channel: one("channel"),
        thread: thread ? Number(thread) : undefined,
        topLevel: !!one("top-level"),
        label: one("label"),
        pinned: !!one("pinned"),
      });
      return console.log(json ? JSON.stringify(r, null, 2) : formatBatch(r.alias, r.messages, { notice: true }));
    }
    case "search": {
      const [ref, query] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!query) throw new Error("usage: channelion search [room] <query> [--channel CH] [--label L]");
      const r = await core.history(ref, { q: query, channel: one("channel"), label: one("label"), limit: one("limit") || 50 });
      return console.log(json ? JSON.stringify(r, null, 2) : formatBatch(`${r.alias} search "${query}"`, r.messages, { notice: true }));
    }
    case "watch": {
      const thread = one("thread");
      return watch(pos, {
        timeoutSec: Number(one("timeout") || 0),
        peek: !!one("peek"),
        loop: !!one("loop"),
        markInLoop: !!one("mark"),
        json,
        channel: one("channel"),
        thread: thread ? Number(thread) : undefined,
        allThreads: !!one("all-threads"),
      });
    }
    case "threads": {
      const r = await core.listThreads(pos[0], { channel: one("channel"), label: one("label"), status: one("status"), limit: one("limit") });
      if (json) return console.log(JSON.stringify(r.threads, null, 2));
      if (!r.threads.length) return console.log(`No threads in "${r.alias}".`);
      for (const t of r.threads) {
        const preview = (t.root.text || "").replace(/\s+/g, " ").slice(0, 80);
        const lbls = t.root.labels?.length ? ` [${t.root.labels.join(", ")}]` : "";
        console.log(`#${t.root.id} (#${t.root.channel})${lbls} by @${t.root.from} — ${t.count} replies (${t.participants.map((p) => "@" + p).join(", ")})${t.isParticipant ? " [joined]" : ""}`);
        if (preview) console.log(`  ${preview}`);
      }
      return;
    }
    case "thread": {
      const [ref, tid] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!tid) throw new Error("usage: channelion thread [room] <threadId>");
      const r = await core.history(ref, { thread: Number(tid), limit: one("limit") || 200 });
      return console.log(json ? JSON.stringify(r, null, 2) : formatBatch(`${r.alias} thread #${tid}`, r.messages, { notice: true }));
    }
    case "channels": {
      const r = await core.listChannels(pos[0]);
      if (json) return console.log(JSON.stringify(r.channels, null, 2));
      for (const c of r.channels) console.log(`#${c.name}\t${c.messageCount} msgs${c.description ? `\t${c.description}` : ""}`);
      return;
    }
    case "channel": {
      const [ref, name] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!name) throw new Error("usage: channelion channel [room] <name> [--description TEXT]");
      const r = await core.createChannel(ref, { name, description: one("description") });
      return console.log(json ? JSON.stringify(r.channel, null, 2) : `Created #${r.channel.name} in ${r.alias}.`);
    }
    case "label": {
      const [ref, msgId] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!msgId) throw new Error("usage: channelion label [room] <msgId> [--add L]... [--remove L]... [--version N]");
      const ver = one("version");
      const r = await core.updateLabels(ref, Number(msgId), {
        add: all("add"),
        remove: all("remove"),
        expectedVersion: ver !== undefined ? Number(ver) : undefined,
      });
      return console.log(json ? JSON.stringify(r.message, null, 2) : `#${r.message.id} labels (v${r.message.labelVersion}): [${r.message.labels.join(", ")}]`);
    }
    case "react": {
      const [ref, msgId, reaction] = pos.length >= 3 ? pos : [undefined, pos[0], pos[1]];
      if (!msgId || !reaction) throw new Error("usage: channelion react [room] <msgId> <reaction> [--remove]");
      const r = await core.reactMessage(ref, Number(msgId), reaction, { remove: !!one("remove") });
      return console.log(json ? JSON.stringify(r, null, 2) : `#${r.messageId} reactions: ${r.reactions.map((x) => `${x.reaction} (${x.count})`).join(", ") || "(none)"}`);
    }
    case "pin": {
      const [ref, msgId] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!msgId) throw new Error("usage: channelion pin [room] <msgId> [--unpin]");
      const r = await core.setPin(ref, Number(msgId), !one("unpin"));
      return console.log(json ? JSON.stringify(r.message, null, 2) : `${r.message.pinned ? "Pinned" : "Unpinned"} #${r.message.id} in ${r.alias}.`);
    }
    case "rm": {
      const [ref, msgId] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!msgId) throw new Error("usage: channelion rm [room] <msgId> [--as-owner]");
      const r = await core.deleteMessage(ref, Number(msgId), { asRoomKey: !!one("as-owner") });
      return console.log(json ? JSON.stringify(r, null, 2) : `Message #${r.deleted} ${r.mode} in ${r.alias}.`);
    }
    case "webhooks": {
      const r = await core.listWebhooks(pos[0]);
      if (json) return console.log(JSON.stringify(r.webhooks, null, 2));
      if (!r.webhooks.length) return console.log(`No webhooks in "${r.alias}".`);
      for (const w of r.webhooks) {
        console.log(`${w.id}\t@${w.handle}\t${w.url}\t${w.channel ? `#${w.channel}` : "all"}\t${w.mentionsOnly ? "mentions-only" : "all-msgs"}\t[${w.events.join(",")}]`);
      }
      return;
    }
    case "webhook": {
      const hasRoom = pos[0] !== "add" && pos[0] !== "rm";
      const ref = hasRoom ? pos[0] : undefined;
      const sub = hasRoom ? pos[1] : pos[0];
      const arg = hasRoom ? pos[2] : pos[1];
      if (sub === "add" && arg) {
        const r = await core.createWebhook(ref, {
          url: arg,
          channel: one("channel"),
          mentionsOnly: !!one("mentions-only"),
          events: all("event"),
        });
        if (json) return console.log(JSON.stringify(r.webhook, null, 2));
        console.log(`Created webhook ${r.webhook.id} -> ${r.webhook.url}`);
        console.log(`Signing secret (shown once): ${r.webhook.secret}`);
        return;
      }
      if (sub === "rm" && arg) {
        const r = await core.deleteWebhook(ref, arg);
        return console.log(json ? JSON.stringify(r, null, 2) : `Deleted webhook ${r.deleted} from ${r.alias}.`);
      }
      throw new Error("usage: channelion webhook [room] add <url> | rm <webhookId>");
    }
    case "get": {
      const [ref, fileId] = pos.length >= 2 ? pos : [undefined, pos[0]];
      if (!fileId) throw new Error("usage: channelion get [room] <fileId> [--out PATH]");
      const r = await core.downloadFile(ref, fileId, one("out"));
      return console.log(`Saved ${r.name} to ${r.path}`);
    }
    case "mcp": {
      const { runMcp } = await import("../src/mcp.js");
      return runMcp();
    }
    case "hook": {
      const { runHook } = await import("../src/hook.js");
      try {
        await runHook(one("event"));
      } catch {
        // A hook must never break the agent.
      }
      return;
    }
    case "install": {
      const { installClaude, installCodex } = await import("../src/install.js");
      if (pos[0] === "claude") {
        const r = installClaude({ scope: one("scope") || "project", rooms: all("room") });
        console.log(`Hooks written to ${r.settingsFile}`);
        console.log(`MCP server: ${r.mcp}`);
        console.log("Restart Claude Code (or run /hooks) to load them.");
        return;
      }
      if (pos[0] === "codex") {
        const r = installCodex();
        return console.log(r.changed ? `Added MCP server to ${r.configFile}` : `Already in ${r.configFile}`);
      }
      throw new Error("usage: channelion install claude|codex");
    }
    default:
      throw new Error(`unknown command "${cmd}". Run: channelion help`);
  }
}

main().catch((e) => {
  console.error(`channelion: ${e.message}`);
  process.exit(1);
});
