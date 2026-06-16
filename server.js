const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const url = require("url");

const API_KEY = process.env.ANTHROPIC_API_KEY;
const AGENT_ID = process.env.AGENT_ID;
const ENVIRONMENT_ID = process.env.ENVIRONMENT_ID;
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");
const SESSION_FILE = "/tmp/session.json";

const MIME = {
  ".html": "text/html", ".json": "application/json",
  ".js": "application/javascript", ".png": "image/png",
  ".svg": "image/svg+xml", ".css": "text/css"
};

function loadSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); }
  catch (e) { return null; }
}

function saveSession(data) {
  fs.writeFileSync(SESSION_FILE, JSON.stringify(data));
}

function apiCall(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : "";
    const options = {
      hostname: "api.anthropic.com", path: urlPath, method,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "managed-agents-2026-04-01",
        "Content-Length": Buffer.byteLength(bodyStr),
      },
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", chunk => (data += chunk));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function readBody(req) {
  return new Promise(resolve => {
    let b = "";
    req.on("data", c => (b += c));
    req.on("end", () => resolve(b));
  });
}

function sendJSON(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(data));
}

async function getOrCreateSession() {
  const saved = loadSession();
  if (saved && saved.id) {
    const check = await apiCall("GET", `/v1/sessions/${saved.id}`, null);
    if (check.status === 200 && check.body.status !== "archived") {
      console.log("Reusing existing session:", saved.id);
      return { id: saved.id, isNew: false };
    }
  }
  const result = await apiCall("POST", "/v1/sessions", {
    agent: AGENT_ID,
    environment_id: ENVIRONMENT_ID,
    resources: [{ type: "memory_store", memory_store_id: "memstore_01LMHsggHLgQPw2ENMpzJkVB" }]
  });
  if (result.status !== 200) throw new Error(result.body.error?.message || "Failed to create session");
  saveSession({ id: result.body.id });
  console.log("Created new session:", result.body.id);
  return { id: result.body.id, isNew: true };
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
    });
    res.end();
    return;
  }

  if (req.method === "POST" && parsed.pathname === "/api/start") {
    try {
      const session = await getOrCreateSession();
      sendJSON(res, 200, session);
    } catch (e) {
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  if (req.method === "POST" && parsed.pathname === "/api/new-session") {
    try {
      try { fs.unlinkSync(SESSION_FILE); } catch(e) {}
      const session = await getOrCreateSession();
      sendJSON(res, 200, session);
    } catch (e) {
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  const chatMatch = parsed.pathname.match(/^\/api\/chat\/(.+)$/);
  if (req.method === "POST" && chatMatch) {
    try {
      const body = JSON.parse(await readBody(req));

      const beforeEvents = await apiCall("GET", `/v1/sessions/${chatMatch[1]}/events`, null);
      const seenIds = new Set((beforeEvents.body.data || []).map(e => e.id));

      await apiCall("POST", `/v1/sessions/${chatMatch[1]}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: body.text }] }],
      });

      for (let i = 0; i < 45; i++) {
        await sleep(2000);
        const poll = await apiCall("GET", `/v1/sessions/${chatMatch[1]}/events`, null);
        if (!poll.body.data) continue;
        let agentText = "", idle = false;
        for (const evt of poll.body.data) {
          if (seenIds.has(evt.id)) continue;
          if (evt.type === "agent.message" && evt.content)
            for (const b of evt.content)
              if (b.type === "text") agentText += b.text;
          if (evt.type === "session.status_idle") idle = true;
        }
        if (agentText) { sendJSON(res, 200, { text: agentText }); return; }
        if (idle && i > 3) { sendJSON(res, 200, { text: "The agent finished but sent no text." }); return; }
      }
      sendJSON(res, 200, { text: "The agent is taking longer than expected. Please try again." });
    } catch (e) {
      sendJSON(res, 500, { error: e.message });
    }
    return;
  }

  let filePath = parsed.pathname === "/" ? "/index.html" : parsed.pathname;
  filePath = path.join(PUBLIC, filePath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(fs.readFileSync(filePath));
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => console.log(`PMO Consultant Team running on port ${PORT}`));
