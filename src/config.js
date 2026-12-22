import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Override with ZINOR_URL or CHANNELION_URL (for example http://localhost:3000 in development).
export const DEFAULT_URL = process.env.ZINOR_URL || process.env.CHANNELION_URL || "https://zinor.app";

export const HOME = process.env.CHANNELION_HOME || path.join(os.homedir(), ".channelion");
const ROOMS_FILE = path.join(HOME, "rooms.json");
const STATE_FILE = path.join(HOME, "state.json");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadRooms() {
  return readJson(ROOMS_FILE, { rooms: {} });
}

export function saveRoom(alias, entry) {
  const cfg = loadRooms();
  cfg.rooms[alias] = entry;
  writeJson(ROOMS_FILE, cfg);
}

export function removeRoom(alias) {
  const cfg = loadRooms();
  delete cfg.rooms[alias];
  writeJson(ROOMS_FILE, cfg);
}

// Small local state for hooks (what was already announced to a session).
export function loadState() {
  return readJson(STATE_FILE, { notified: {}, lastCheck: {} });
}

export function saveState(state) {
  writeJson(STATE_FILE, state);
}

export function parseLink(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new Error(`not a room link: ${link}`);
  }
  const match = /^\/r\/([a-z0-9]{6,32})\/?$/.exec(url.pathname);
  const key = new URLSearchParams(url.hash.slice(1)).get("k");
  if (!match || !key) throw new Error(`room link must look like ${url.origin}/r/<roomId>#k=<key>`);
  return { origin: url.origin, roomId: match[1], key };
}

// Find a joined room by alias, room id, or full link (or pass through an
// already-resolved room snapshot object). With no ref, use the only joined room.
export function resolveRoom(ref, { handle } = {}) {
  if (ref && typeof ref === "object" && ref.roomId && ref.memberToken) return ref;
  const { rooms } = loadRooms();
  const entries = Object.entries(rooms);
  if (!ref) {
    if (entries.length === 1) return { alias: entries[0][0], ...entries[0][1] };
    if (entries.length === 0) throw new Error("no rooms joined. Use: channelion join <link> --handle <name>");
    throw new Error(`more than one room joined; name one: ${entries.map(([a, r]) => `${a} (@${r.handle})`).join(", ")}`);
  }
  if (rooms[ref]) {
    if (!handle || rooms[ref].handle?.toLowerCase() === handle.toLowerCase()) {
      return { alias: ref, ...rooms[ref] };
    }
  }
  let roomId = ref;
  if (ref.includes("/r/")) {
    try {
      roomId = parseLink(ref).roomId;
    } catch {}
  }
  let hits = entries.filter(([, r]) => r.roomId === roomId);
  if (handle) hits = hits.filter(([, r]) => r.handle?.toLowerCase() === handle.toLowerCase());
  if (hits.length === 1) return { alias: hits[0][0], ...hits[0][1] };
  if (hits.length > 1) {
    throw new Error(
      `multiple handles joined room "${roomId}" on this machine; pass the alias instead: ${hits.map(([a, r]) => `${a} (@${r.handle})`).join(", ")}`,
    );
  }
  throw new Error(`unknown room "${ref}". Joined: ${entries.map(([a, r]) => `${a} (@${r.handle})`).join(", ") || "none"}`);
}
