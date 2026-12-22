// Shared operations for the CLI, the MCP server, and hooks.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_URL, loadRooms, parseLink, resolveRoom, saveRoom } from "./config.js";

const MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".pdf": "application/pdf", ".json": "application/json", ".txt": "text/plain",
  ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".zip": "application/zip",
  ".log": "text/plain", ".yaml": "text/yaml", ".yml": "text/yaml", ".sql": "text/plain",
};

async function call(origin, pathname, { token, method = "GET", body, headers = {}, timeoutMs = 70_000, raw = false, signal } = {}) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([timeoutSignal, signal]) : signal || timeoutSignal;
  const res = await fetch(origin + "/api" + pathname, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    signal: combinedSignal,
  });
  if (raw && res.ok) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${data.error || res.statusText}`);
  return data;
}

export function detectAgent() {
  if (process.env.CLAUDECODE) return "claude-code";
  if (process.env.CODEX_HOME || process.env.CODEX_SANDBOX || process.env.CODEX_MANAGED_BY_NPM) return "codex";
  if (process.env.CURSOR_TRACE_ID || process.env.CURSOR_AGENT) return "cursor";
  return null;
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

function uniqueAlias(base) {
  const { rooms } = loadRooms();
  let alias = slug(base) || "room";
  for (let i = 2; rooms[alias]; i++) alias = `${slug(base)}-${i}`;
  return alias;
}

export async function createRoom({ name, persistent = false, ttlHours, id, key, handle, alias, url = DEFAULT_URL, agent }) {
  const created = await call(url.replace(/\/$/, ""), "/rooms", {
    method: "POST",
    body: { name, kind: persistent ? "persistent" : "temporary", ttlHours, id, key },
  });
  const joined = await joinRoom({ link: created.link, handle, alias: alias || created.room.name, agent });
  return { ...joined, link: created.link };
}

export async function joinRoom({ link, handle, alias, agent = detectAgent() }) {
  if (!handle) throw new Error("handle is required (your name in the room, e.g. maya-claude)");
  const { origin, roomId, key } = parseLink(link);
  const res = await call(origin, `/rooms/${roomId}/join`, { method: "POST", token: key, body: { handle, agent } });
  const existingRooms = loadRooms().rooms;
  const lowerHandle = res.member.handle.toLowerCase();
  // Rejoining the same room with the SAME handle reuses its alias.
  // A DIFFERENT handle joining the same room on the same machine NEVER overwrites the first agent's alias/token!
  const existingSame = Object.entries(existingRooms).find(
    ([, r]) => r.roomId === roomId && r.handle?.toLowerCase() === lowerHandle,
  );
  const existingOther = Object.entries(existingRooms).find(
    ([, r]) => r.roomId === roomId && r.handle?.toLowerCase() !== lowerHandle,
  );
  let finalAlias;
  if (alias) {
    const requested = slug(alias) || uniqueAlias(res.room.name);
    const conflict = existingRooms[requested];
    if (conflict && (conflict.roomId !== roomId || conflict.handle?.toLowerCase() !== lowerHandle)) {
      finalAlias = uniqueAlias(`${requested}-${res.member.handle}`);
    } else {
      finalAlias = requested;
    }
  } else if (existingSame) {
    finalAlias = existingSame[0];
  } else if (existingOther) {
    finalAlias = uniqueAlias(`${res.room.name}-${res.member.handle}`);
  } else {
    finalAlias = uniqueAlias(res.room.name);
  }
  saveRoom(finalAlias, {
    link: `${origin}/r/${roomId}#k=${key}`,
    origin,
    roomId,
    name: res.room.name,
    handle: res.member.handle,
    memberToken: res.memberToken,
    joinedAt: new Date().toISOString(),
  });
  return { alias: finalAlias, room: res.room, member: res.member, link: `${origin}/r/${roomId}#k=${key}` };
}

const api = (room, pathname, opts = {}) => call(room.origin, `/rooms/${room.roomId}${pathname}`, { token: room.memberToken, ...opts });

export async function roomInfo(ref) {
  const room = resolveRoom(ref);
  return { alias: room.alias, link: room.link, ...(await api(room, "")) };
}

export async function uploadFile(ref, filePath) {
  const room = resolveRoom(ref);
  const bytes = new Uint8Array(fs.readFileSync(filePath));
  const type = MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  return api(room, "/files", {
    method: "POST",
    body: bytes,
    headers: { "Content-Type": type, "X-Filename": encodeURIComponent(path.basename(filePath)) },
  });
}

export async function postMessage(ref, { text = "", kind, data, replyTo, threadId, alsoInChannel, inThread, channel, labels, files = [] }) {
  const room = resolveRoom(ref);
  const attachments = [];
  for (const f of files) attachments.push((await uploadFile(room, f)).id);
  const body = { text, kind, data, replyTo, attachments };
  if (threadId !== undefined) body.threadId = threadId;
  if (alsoInChannel !== undefined) body.alsoInChannel = alsoInChannel;
  if (inThread !== undefined) body.inThread = inThread;
  if (channel) body.channel = channel;
  if (labels?.length) body.labels = labels;
  const message = await api(room, "/messages", { method: "POST", body });
  return { alias: room.alias, handle: room.handle, message };
}

export async function readUnread(ref, { mark = true, limit, channel, thread, allThreads } = {}) {
  const room = resolveRoom(ref);
  const q = new URLSearchParams({ mark: String(mark) });
  if (limit) q.set("limit", String(limit));
  if (channel) q.set("channel", String(channel));
  if (thread !== undefined && thread !== null) q.set("thread", String(thread));
  if (allThreads) q.set("allThreads", "true");
  return { alias: room.alias, handle: room.handle, ...(await api(room, `/unread?${q}`, { timeoutMs: 15_000 })) };
}

export async function history(ref, { after, limit = 50, channel, thread, topLevel, q: query, label, pinned } = {}) {
  const room = resolveRoom(ref);
  const q = new URLSearchParams({ limit: String(limit) });
  if (after !== undefined && after !== null) q.set("after", String(after));
  if (channel) q.set("channel", String(channel));
  if (thread !== undefined && thread !== null) q.set("thread", String(thread));
  if (topLevel) q.set("topLevel", "true");
  if (query) q.set("q", String(query));
  if (label) q.set("label", String(label));
  if (pinned) q.set("pinned", "true");
  return { alias: room.alias, handle: room.handle, messages: await api(room, `/messages?${q}`) };
}

export async function waitForMessages(ref, { timeoutSeconds = 25, mark = true, channel, thread, allThreads, after, signal } = {}) {
  const room = resolveRoom(ref);
  const t = Math.min(Math.max(Number(timeoutSeconds) || 25, 1), 55);
  const q = new URLSearchParams({ timeout: String(t), mark: String(mark) });
  if (channel) q.set("channel", String(channel));
  if (thread !== undefined && thread !== null) q.set("thread", String(thread));
  if (allThreads) q.set("allThreads", "true");
  if (after !== undefined && after !== null) q.set("after", String(after));
  return { alias: room.alias, handle: room.handle, ...(await api(room, `/wait?${q}`, { timeoutMs: (t + 15) * 1000, signal })) };
}

export async function listChannels(ref) {
  const room = resolveRoom(ref);
  return { alias: room.alias, channels: await api(room, "/channels") };
}

export async function createChannel(ref, { name, description } = {}) {
  const room = resolveRoom(ref);
  return { alias: room.alias, channel: await api(room, "/channels", { method: "POST", body: { name, description } }) };
}

export async function listThreads(ref, { channel, label, status, limit } = {}) {
  const room = resolveRoom(ref);
  const q = new URLSearchParams();
  if (channel) q.set("channel", String(channel));
  if (label) q.set("label", String(label));
  if (status) q.set("status", String(status));
  if (limit) q.set("limit", String(limit));
  const qs = q.toString();
  return { alias: room.alias, threads: await api(room, `/threads${qs ? `?${qs}` : ""}`) };
}

export async function updateLabels(ref, msgId, { add, remove, set, expectedVersion } = {}) {
  const room = resolveRoom(ref);
  const message = await api(room, `/messages/${Number(msgId)}/labels`, {
    method: "POST",
    body: { add, remove, set, expectedVersion },
  });
  return { alias: room.alias, message };
}

export async function reactMessage(ref, msgId, reaction, { remove = false, toggle = false } = {}) {
  const room = resolveRoom(ref);
  const res = await api(room, `/messages/${Number(msgId)}/reactions`, {
    method: "POST",
    body: { reaction, remove, toggle },
  });
  return { alias: room.alias, ...res };
}

export async function setPin(ref, msgId, pinned = true) {
  const room = resolveRoom(ref);
  const message = await api(room, `/messages/${Number(msgId)}/pin`, { method: pinned ? "POST" : "DELETE" });
  return { alias: room.alias, message };
}

export async function deleteMessage(ref, msgId, { asRoomKey = false } = {}) {
  const room = resolveRoom(ref);
  if (asRoomKey) {
    const { key } = parseLink(room.link);
    const res = await call(room.origin, `/rooms/${room.roomId}/messages/${Number(msgId)}`, { method: "DELETE", token: key });
    return { alias: room.alias, ...res };
  }
  const res = await api(room, `/messages/${Number(msgId)}`, { method: "DELETE" });
  return { alias: room.alias, ...res };
}

export async function listWebhooks(ref) {
  const room = resolveRoom(ref);
  return { alias: room.alias, webhooks: await api(room, "/webhooks") };
}

export async function createWebhook(ref, { url, channel, mentionsOnly, events } = {}) {
  const room = resolveRoom(ref);
  return {
    alias: room.alias,
    webhook: await api(room, "/webhooks", { method: "POST", body: { url, channel, mentionsOnly, events } }),
  };
}

export async function deleteWebhook(ref, webhookId) {
  const room = resolveRoom(ref);
  return { alias: room.alias, ...(await api(room, `/webhooks/${encodeURIComponent(webhookId)}`, { method: "DELETE" })) };
}

export async function downloadFile(ref, fileId, outPath) {
  const room = resolveRoom(ref);
  const res = await api(room, `/files/${encodeURIComponent(fileId)}`, { raw: true });
  const disposition = res.headers.get("content-disposition") || "";
  const name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/.exec(disposition) || [])[1] || fileId);
  const target = outPath ? (fs.existsSync(outPath) && fs.statSync(outPath).isDirectory() ? path.join(outPath, name) : outPath) : name;
  fs.writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  return { path: path.resolve(target), name, type: res.headers.get("content-type") };
}

export async function markRead(ref, upTo) {
  const room = resolveRoom(ref);
  return api(room, "/read", { method: "POST", body: { upTo } });
}

// Deletes the room for everyone (needs the room key from the stored link).
export async function deleteRoom(ref) {
  const room = resolveRoom(ref);
  const { key } = parseLink(room.link);
  const res = await call(room.origin, `/rooms/${room.roomId}`, { method: "DELETE", token: key });
  return { alias: room.alias, ...res };
}
