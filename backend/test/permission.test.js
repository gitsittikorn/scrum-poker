// ROUND 2 §10 — Server-side authorization tests
// รัน offline ทั้งหมด: สร้าง RSA keypair จริง + local HTTP server แทน Google certs
// และ RTDB REST (ผ่าน env override) — ไม่แตะ ClickUp จริง / Firebase จริง
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const http = require("node:http");
const express = require("express");

const { verifyIdToken, readRoomMember, createClickUpAuthMiddleware } = require("../permission");

// ── test fixtures ──

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const pubPem = publicKey.export({ type: "spki", format: "pem" });
const KID = "test-kid-1";

/** mock cert endpoint แบบ Google (JSON {kid: pem}) — test ใช้ public key PEM ตรง ๆ */
let certsServer;
let rtdbServer;
let rtdbResponses = {}; // path → {status, body}

async function startServers() {
  await stopServers();
  rtdbResponses = {}; // กัน fixture รั่วข้ามเคส
  certsServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ [KID]: pubPem }));
  });
  rtdbServer = http.createServer((req, res) => {
    const key = req.url.split("?")[0];
    const mock = rtdbResponses[key];
    res.setHeader("Content-Type", "application/json");
    if (mock) {
      res.statusCode = mock.status ?? 200;
      res.end(JSON.stringify(mock.body));
    } else {
      res.statusCode = 404;
      res.end("null");
    }
  });
  await new Promise((r) => certsServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => rtdbServer.listen(0, "127.0.0.1", r));
  return {
    certsUrl: `http://127.0.0.1:${certsServer.address().port}/certs`,
    dbUrl: `http://127.0.0.1:${rtdbServer.address().port}`,
  };
}
async function stopServers() {
  for (const s of [certsServer, rtdbServer]) {
    if (s) await new Promise((r) => s.close(r));
  }
  certsServer = null;
  rtdbServer = null;
}

function makeToken({ aud = "test-project", uid = "uid-1", expOffsetSec = 3600, kid = KID } = {}) {
  const header = b64url(JSON.stringify({ alg: "RS256", kid }));
  const payload = b64url(
    JSON.stringify({
      aud,
      uid,
      sub: uid,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    }),
  );
  const sig = crypto.sign(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    privateKey,
  );
  return `${header}.${payload}.${b64url(sig)}`;
}

function makeEnv({ certsUrl, dbUrl, requireAuth } = {}) {
  return {
    FIREBASE_PROJECT_ID: "test-project",
    FIREBASE_PUBLIC_CERTS_URL: certsUrl,
    FIREBASE_DATABASE_URL: dbUrl,
    ...(requireAuth !== undefined ? { CLICKUP_REQUIRE_AUTH: requireAuth ? "1" : "0" } : {}),
  };
}

// ── verifyIdToken ──

test("verifyIdToken: token ที่เซ็นด้วย key จริง + aud ถูก → ได้ payload มี uid", async () => {
  const { certsUrl } = await startServers();
  try {
    const payload = await verifyIdToken(makeToken({ uid: "uid-abc" }), makeEnv({ certsUrl }));
    assert.equal(payload.uid, "uid-abc");
  } finally {
    await stopServers();
  }
});

test("verifyIdToken: aud ไม่ตรง project → 401", async () => {
  const { certsUrl } = await startServers();
  try {
    await assert.rejects(
      () => verifyIdToken(makeToken({ aud: "other-project" }), makeEnv({ certsUrl })),
      (e) => e.status === 401,
    );
  } finally {
    await stopServers();
  }
});

test("verifyIdToken: token หมดอายุ → 401", async () => {
  const { certsUrl } = await startServers();
  try {
    await assert.rejects(
      () => verifyIdToken(makeToken({ expOffsetSec: -3600 }), makeEnv({ certsUrl })),
      (e) => e.status === 401,
    );
  } finally {
    await stopServers();
  }
});

test("verifyIdToken: ลายเซ็นถูกแกล้ง → 401 (tampered payload)", async () => {
  const { certsUrl } = await startServers();
  try {
    const token = makeToken();
    const [h, , s] = token.split(".");
    const evilPayload = b64url(JSON.stringify({ aud: "test-project", uid: "hacker", exp: Math.floor(Date.now() / 1000) + 600 }));
    await assert.rejects(
      () => verifyIdToken(`${h}.${evilPayload}.${s}`, makeEnv({ certsUrl })),
      (e) => e.status === 401,
    );
  } finally {
    await stopServers();
  }
});

test("verifyIdToken: token หน้าตาไม่ใช่ JWT → 401 ไม่ throw แปลก ๆ", async () => {
  await assert.rejects(
    () => verifyIdToken("garbage-token", makeEnv({})),
    (e) => e.status === 401,
  );
});

// ── readRoomMember (RTDB REST ผ่าน token ของ user เอง) ──

test("readRoomMember: มี record และไม่ได้ออก → ได้ member data", async () => {
  const { dbUrl } = await startServers();
  try {
    rtdbResponses["/rooms/Kitsune/users/uid-1.json"] = {
      body: { name: "Tien", role: "dev", memberId: "m1" },
    };
    const member = await readRoomMember("Kitsune", "uid-1", "fake-token", makeEnv({ dbUrl }));
    assert.equal(member.memberId, "m1");
  } finally {
    await stopServers();
  }
});

test("readRoomMember: left=true → null (ไม่นับเป็นสมาชิก) · 404/403 → null (fail closed)", async () => {
  const { dbUrl } = await startServers();
  try {
    rtdbResponses["/rooms/Kitsune/users/uid-left.json"] = { body: { left: true } };
    rtdbResponses["/rooms/Kitsune/users/uid-denied.json"] = { status: 403, body: null };
    const env = makeEnv({ dbUrl });
    assert.equal(await readRoomMember("Kitsune", "uid-left", "t", env), null);
    assert.equal(await readRoomMember("Kitsune", "uid-denied", "t", env), null);
    assert.equal(await readRoomMember("Kitsune", "uid-none", "t", env), null); // 404 path
  } finally {
    await stopServers();
  }
});

// ── middleware ผ่าน Express จริง ──

function makeApp(env, onRoute) {
  const app = express();
  app.use(express.json());
  app.use("/api/clickup", createClickUpAuthMiddleware(env));
  app.post("/api/clickup/resolve-task", (req, res) => {
    if (onRoute) onRoute(req);
    res.json({ ok: true });
  });
  // error handler ตามรูปแบบ app.js
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  return app;
}

async function post(app, path, body) {
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("middleware (auth เปิด): ผ่านเมื่อ token ถูก + เป็นสมาชิกห้อง — route ได้ session", async () => {
  const { certsUrl, dbUrl } = await startServers();
  try {
    rtdbResponses["/rooms/Kitsune/users/uid-1.json"] = {
      body: { name: "Tien", role: "dev", memberId: "m1" },
    };
    let seenSession = null;
    const app = makeApp(makeEnv({ certsUrl, dbUrl, requireAuth: true }), (req) => {
      seenSession = req.permissionSession;
    });
    const token = makeToken({ uid: "uid-1" });
    const out = await post(app, "/api/clickup/resolve-task", {
      input: "https://x",
      auth: { idToken: token, roomId: "Kitsune", uid: "uid-1" },
    });
    assert.equal(out.status, 200);
    assert.equal(seenSession.uid, "uid-1");
    assert.equal(seenSession.memberId, "m1");
    assert.equal(seenSession.roomId, "Kitsune");
  } finally {
    await stopServers();
  }
});

test("middleware (auth เปิด): ไม่แนบ auth → 401 · uid ไม่ตรง token → 403 · ไม่ได้อยู่ห้อง → 403", async () => {
  const { certsUrl, dbUrl } = await startServers();
  try {
    const env = makeEnv({ certsUrl, dbUrl, requireAuth: true });
    const token = makeToken({ uid: "uid-1" });
    const noAuth = await post(makeApp(env), "/api/clickup/resolve-task", { input: "x" });
    assert.equal(noAuth.status, 401);
    const wrongUid = await post(makeApp(env), "/api/clickup/resolve-task", {
      input: "x",
      auth: { idToken: token, roomId: "Kitsune", uid: "someone-else" },
    });
    assert.equal(wrongUid.status, 403);
    // uid-1 ยังไม่มี record ในห้อง (rtdbResponses ว่าง)
    const notInRoom = await post(makeApp(env), "/api/clickup/resolve-task", {
      input: "x",
      auth: { idToken: token, roomId: "Kitsune", uid: "uid-1" },
    });
    assert.equal(notInRoom.status, 403);
  } finally {
    await stopServers();
  }
});

test("middleware (auth ปิด — default): ผ่านทุก request แบบเดิม (ไม่พังของเดิม)", async () => {
  const { certsUrl, dbUrl } = await startServers();
  try {
    const env = makeEnv({ certsUrl, dbUrl, requireAuth: false });
    const out = await post(makeApp(env), "/api/clickup/resolve-task", { input: "x" });
    assert.equal(out.status, 200);
  } finally {
    await stopServers();
  }
});
