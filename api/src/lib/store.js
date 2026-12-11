// Shared helpers: storage connections, validation, hashing.
const crypto = require("crypto");
const { TableClient } = require("@azure/data-tables");
const { BlobServiceClient } = require("@azure/storage-blob");

const CONN = process.env.STORAGE_CONNECTION_STRING;
const BOUNDARIES = require("./boundaries.json"); // Telangana + Hyderabad outlines (approximate, Step A)

const CATEGORIES = ["Garbage", "Pothole", "Waste Management"];
const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;
const REPORTS_PER_HOUR = 5;      // new reports per IP per hour
const VOTES_PER_HOUR = 60;       // upvote actions per IP per hour
const ADMIN_FAILS_PER_HOUR = 10; // wrong admin keys per IP per hour
const SOLVES_PER_HOUR = 5;       // 'mark as solved' requests per IP per hour

let ready = null;
let tables = {};
let container = null;

function init() {
  if (!CONN) throw new Error("STORAGE_CONNECTION_STRING is not set");
  if (!ready) {
    ready = (async () => {
      for (const name of ["reports", "votes", "ratelimit"]) {
        const t = TableClient.fromConnectionString(CONN, name);
        await t.createTable().catch(() => {}); // ok if it already exists
        tables[name] = t;
      }
      container = BlobServiceClient.fromConnectionString(CONN).getContainerClient("photos");
      await container.createIfNotExists(); // private container
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const getTable = (n) => tables[n];
const getContainer = () => container;

function clientIpHash(request) {
  // Behind the Cloudflare proxy the real visitor IP arrives in x-client-ip.
  // It is trusted only when the shared PROXY_SECRET matches (so it can't be faked by calling Azure directly).
  let ip = "";
  const secret = process.env.PROXY_SECRET || "";
  const given = request.headers.get("x-proxy-secret") || "";
  if (secret.length >= 12) {
    const a = crypto.createHash("sha256").update(given).digest();
    const b = crypto.createHash("sha256").update(secret).digest();
    if (crypto.timingSafeEqual(a, b)) ip = request.headers.get("x-client-ip") || "";
  }
  if (!ip) {
    const xff = request.headers.get("x-forwarded-for") || "";
    ip = xff.split(",")[0];
  }
  ip = ip.trim().replace(/:\d+$/, "") || "unknown";
  const salt = process.env.IP_SALT || "change-me";
  return crypto.createHash("sha256").update(salt + ip).digest("hex").slice(0, 32);
}

// Counts recent actions for a key; table "ratelimit": PartitionKey=key, RowKey=ISO time + random.
async function countRecent(key, sinceMs) {
  const since = new Date(Date.now() - sinceMs).toISOString();
  let n = 0;
  const iter = getTable("ratelimit").listEntities({
    queryOptions: { filter: `PartitionKey eq '${key}' and RowKey gt '${since}'`, select: ["RowKey"] },
  });
  for await (const _ of iter) { n++; if (n > 200) break; }
  return n;
}
async function recordAction(key) {
  await getTable("ratelimit").createEntity({
    partitionKey: key,
    rowKey: new Date().toISOString() + "_" + crypto.randomBytes(3).toString("hex"),
  });
}

// ---------- Location checks (point-in-polygon) ----------
function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inAny(lng, lat, rings) { return rings.some((r) => inRing(lng, lat, r)); }

// Returns "outside" (not in Telangana), "telangana" (in Telangana, outside Hyderabad) or "hyderabad".
function locate(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "outside";
  if (!inAny(lng, lat, BOUNDARIES.telangana)) return "outside";
  return inAny(lng, lat, BOUNDARIES.hyderabad) ? "hyderabad" : "telangana";
}
const OUTSIDE_HYD = "Outside Hyderabad";

function cleanText(s, max) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function isValidDeviceId(id) { return typeof id === "string" && /^[A-Za-z0-9-]{16,64}$/.test(id); }
function isValidReportId(id) { return typeof id === "string" && /^[a-f0-9-]{36}$/.test(id); }

// Decodes "data:image/jpeg;base64,...." and checks it really is an image.
function parsePhoto(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  if (buf.length < 500 || buf.length > MAX_PHOTO_BYTES) return null;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const isWebp = buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP";
  if (!(isJpeg || isPng || isWebp)) return null;
  return { buffer: buf, contentType: m[1] };
}

function toPublicReport(e) {
  const approved = e.status === "Solved" && e.solveStatus === "Approved";
  return {
    id: e.rowKey,
    title: e.title,
    category: e.category,
    description: e.description,
    area: e.area,
    lat: e.lat,
    lng: e.lng,
    likes: e.likes,
    status: e.status,
    photo: `/api/photos/${e.rowKey}`,
    createdAt: Date.parse(e.createdIso),
    // Someone has sent proof of a fix and an admin has not decided yet
    solvePending: e.solveStatus === "Pending",
    // The "after" photo and note are public only after an admin approves them
    solvedPhoto: approved ? `/api/photos/${e.rowKey}/solved` : null,
    solveNote: approved ? e.solveNote || "" : "",
  };
}

// Extra detail for the admin page (includes the not-yet-approved note).
function toAdminReport(e) {
  const r = toPublicReport(e);
  r.solveNote = e.solveNote || "";
  r.solveRequestedAt = e.solveIso ? Date.parse(e.solveIso) : null;
  return r;
}

function isAdmin(request) {
  const given = request.headers.get("x-admin-key") || "";
  const real = process.env.ADMIN_KEY || "";
  if (!real || real.length < 12) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

// Checks the admin key with brute-force protection. Returns "ok", "wrong" or "limited".
async function checkAdmin(request) {
  const ipKey = "a_" + clientIpHash(request);
  if ((await countRecent(ipKey, 3600 * 1000)) >= ADMIN_FAILS_PER_HOUR) return "limited";
  if (!isAdmin(request)) { await recordAction(ipKey); return "wrong"; }
  return "ok";
}

module.exports = {
  CATEGORIES, REPORTS_PER_HOUR, VOTES_PER_HOUR, ADMIN_FAILS_PER_HOUR, SOLVES_PER_HOUR,
  init, getTable, getContainer, clientIpHash, countRecent, recordAction,
  BOUNDARIES, locate, OUTSIDE_HYD,
  cleanText, isValidDeviceId, isValidReportId, parsePhoto, toPublicReport, toAdminReport, isAdmin, checkAdmin,
};
