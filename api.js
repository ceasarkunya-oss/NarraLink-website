// Nexus Teachers backend, for Netlify Functions. Class state is stored in Netlify Blobs.
const crypto = require("crypto");
const { getStore } = require("@netlify/blobs");

const CODE_DIGITS = "012345678"; // never 9
const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type,X-Teacher-Key",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
};
const reply = (status, body) => ({ statusCode: status, headers: HEADERS, body: JSON.stringify(body) });
const sha = (text) => crypto.createHash("sha256").update(String(text)).digest("hex");

function newCode(previous) {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_DIGITS[crypto.randomInt(9)]).join("");
  } while (code === previous);
  return code;
}

function makeHandler(storeFor) {
  return async function handler(event) {
    if (event.httpMethod === "OPTIONS") return reply(204, {});
    const m = (event.path || "").match(/\/(?:api|functions\/api)(\/.*)?$/);
    const route = (m && m[1]) || "/";
    let body = {};
    try { body = event.body ? JSON.parse(event.body) : {}; } catch (e) { return reply(400, { error: "Bad request" }); }
    const store = storeFor();
    const loadClass = async () => (await store.get("class", { type: "json" })) || { code: null, locked: false, students: {} };
    const saveClass = (s) => store.setJSON("class", s);
    const loadTeacher = async () => (await store.get("teacher", { type: "json" })) || null;
    const headers = event.headers || {};
    const key = headers["x-teacher-key"] || headers["X-Teacher-Key"] || "";

    // Setup status and first-time password (only works once)
    if (route === "/status" && event.httpMethod === "GET") {
      return reply(200, { setup: Boolean(await loadTeacher()) });
    }
    if (route === "/setup" && event.httpMethod === "POST") {
      if (await loadTeacher()) return reply(409, { error: "Already set up" });
      const pw = String(body.password || "");
      if (pw.length < 4) return reply(400, { error: "Use at least 4 characters" });
      await store.setJSON("teacher", { hash: sha(pw) });
      return reply(200, { ok: true });
    }

    // Learner routes: the class code is the only secret needed
    if (route === "/join" && event.httpMethod === "POST") {
      const s = await loadClass();
      if (!s.code || String(body.code) !== s.code) return reply(403, { error: "Wrong code" });
      const name = String(body.name || "Learner").slice(0, 40);
      for (const [t, st] of Object.entries(s.students)) if (st.name === name) delete s.students[t];
      const token = crypto.randomBytes(16).toString("hex");
      s.students[token] = { name, joined: new Date().toISOString(), seen: Date.now(), inbox: [] };
      await saveClass(s);
      return reply(200, { token });
    }
    if (route === "/poll" && event.httpMethod === "POST") {
      const s = await loadClass();
      const st = s.students[body.token];
      if (!st) return reply(403, { error: "Not connected" });
      st.seen = Date.now();
      const messages = st.inbox;
      st.inbox = [];
      await saveClass(s);
      return reply(200, { messages, locked: s.locked });
    }

    // Teacher routes: need the password set during setup
    const teacher = await loadTeacher();
    if (!teacher) return reply(403, { error: "Set up the teacher password first" });
    if (sha(key) !== teacher.hash) return reply(403, { error: "Wrong teacher password" });

    if (route === "/state" && event.httpMethod === "GET") {
      const s = await loadClass();
      const now = Date.now();
      return reply(200, {
        code: s.code,
        locked: s.locked,
        students: Object.values(s.students).map((st) => ({
          name: st.name,
          status: now - st.seen < 15000 ? "Online" : "Offline",
          joined: st.joined,
        })),
      });
    }
    if (route === "/code" && event.httpMethod === "POST") {
      const s = await loadClass();
      s.code = newCode(s.code);
      s.students = {};
      await saveClass(s);
      return reply(200, { code: s.code });
    }
    if (route === "/message" && event.httpMethod === "POST") {
      const s = await loadClass();
      const text = String(body.text || "").slice(0, 500);
      if (!text) return reply(400, { error: "Empty message" });
      for (const st of Object.values(s.students)) st.inbox.push(text);
      await saveClass(s);
      return reply(200, { sent: Object.keys(s.students).length });
    }
    if (route === "/lock" && event.httpMethod === "POST") {
      const s = await loadClass();
      s.locked = Boolean(body.locked);
      await saveClass(s);
      return reply(200, { locked: s.locked });
    }
    return reply(404, { error: "Unknown route" });
  };
}

exports.makeHandler = makeHandler;
exports.handler = makeHandler(() => getStore({ name: "nexus-class", consistency: "strong" }));
