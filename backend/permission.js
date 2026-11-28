// Server-side authorization for the ClickUp proxy — ROUND 2 §10
//
// สิ่งที่บังคับใช้ได้จริงในสถาปัตยกรรมปัจจุบัน (anonymous auth + self-selected
// member identity):
//   1. verify Firebase ID token (RS256 vs Google public certs) → ยืนยัน "session
//      uid" นี้มาจาก Firebase Auth จริง (ไม่ใช่ uid ปลอมที่ client เขียนเอง)
//   2. room membership: uid นั้นต้องมี user record ใน rooms/{roomId}/users
//      (อ่านผ่าน RTDB REST ด้วย **token ของ user เอง** — server ไม่ต้องมี
//      admin credential ใด ๆ)
//
// สิ่งที่ยังบังคับใช้ฝั่ง server ไม่ได้ (รายงานไว้ตรง ๆ — ห้ามอ้างว่าปลอดภัย):
//   - การสวมรอยสมาชิก (client เลือก memberId คนอื่นได้ เพราะไม่มี verified identity)
//   - การแก้ template/override โดยตรงผ่าน Firebase SDK (ยังไม่มี server-side
//     rules — repo ไม่มี database.rules.json ให้ตรวจ)
//   → per-key permission resolution ฝั่ง server ทำได้เมื่อเพิ่ม firebase-admin +
//     security rules ในอนาคต (เตรียมทางไว้แล้วที่ req.permissionSession)
//
// Env:
//   CLICKUP_REQUIRE_AUTH=1     เปิดบังคับ (default: off — พฤติกรรมเดิม + เตือนใน log)
//   FIREBASE_PROJECT_ID        aud ที่ยอมรับ (default: scrum-poker-5fbac)
//   FIREBASE_DATABASE_URL      RTDB REST base (default: ของโปรเจกต์)
//   FIREBASE_PUBLIC_CERTS_URL  JSON {kid: cert/key PEM} (default: Google —
//                              test ชี้ไปที่ local server ได้)
const crypto = require("crypto");

const GOOGLE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const DEFAULT_PROJECT_ID = "scrum-poker-5fbac";
const DEFAULT_DB_URL =
  "https://scrum-poker-5fbac-default-rtdb.asia-southeast1.firebasedatabase.app";

function b64urlToBuf(s) {
  return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

let cachedCerts = { at: 0, value: null };

async function fetchCerts(certsUrl) {
  // cache 1 ชม. (Google max-age ~1ชม.) — ไม่ยิงทุก request
  if (cachedCerts.value && Date.now() - cachedCerts.at < 3600_000) return cachedCerts.value;
  const res = await fetch(certsUrl);
  if (!res.ok) throw Object.assign(new Error("ดึง public certificates ไม่สำเร็จ"), { status: 502 });
  const value = await res.json();
  cachedCerts = { at: Date.now(), value };
  return value;
}

/** PEM (x509 cert ของ Google หรือ public key PEM ตอน test) → KeyObject */
function publicKeyFromPem(pem) {
  if (String(pem).includes("BEGIN CERTIFICATE")) {
    return new crypto.X509Certificate(pem).publicKey;
  }
  return crypto.createPublicKey(String(pem));
}

/**
 * Verify Firebase ID token — คืน payload (มี .uid) หรือ throw (status 401/502)
 * RS256 only · ตรวจ aud + exp (skew 5 นาที)
 */
async function verifyIdToken(idToken, env = process.env) {
  const token = String(idToken || "");
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw Object.assign(new Error("token ไม่ถูกต้อง"), { status: 401 });
  }
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlToBuf(parts[0]).toString("utf8"));
    payload = JSON.parse(b64urlToBuf(parts[1]).toString("utf8"));
  } catch {
    throw Object.assign(new Error("token ไม่ถูกต้อง"), { status: 401 });
  }
  if (header.alg !== "RS256" || !header.kid) {
    throw Object.assign(new Error("token ไม่ถูกต้อง"), { status: 401 });
  }
  const project = env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID;
  if (payload.aud !== project) {
    throw Object.assign(new Error("token ไม่ใช่ของโปรเจกต์นี้"), { status: 401 });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < nowSec - 300) {
    throw Object.assign(new Error("token หมดอายุ"), { status: 401 });
  }
  const certs = await fetchCerts(env.FIREBASE_PUBLIC_CERTS_URL || GOOGLE_CERTS_URL);
  const pem = certs[header.kid];
  if (!pem) {
    throw Object.assign(new Error("ไม่พบ signing key ของ token"), { status: 401 });
  }
  const ok = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: publicKeyFromPem(pem) },
    b64urlToBuf(parts[2]),
  );
  if (!ok) {
    throw Object.assign(new Error("ลายเซ็น token ไม่ถูกต้อง"), { status: 401 });
  }
  return payload;
}

/** อ่าน user record ในห้องผ่าน RTDB REST ด้วย token ของ user เอง (ไม่มี server secret) */
async function readRoomMember(roomId, uid, idToken, env = process.env) {
  const base = (env.FIREBASE_DATABASE_URL || DEFAULT_DB_URL).replace(/\/+$/, "");
  const url = `${base}/rooms/${encodeURIComponent(roomId)}/users/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`;
  const res = await fetch(url);
  if (!res.ok) {
    // 401/403 = rules ไม่ให้อ่าน / token ตาย — ถือว่าไม่มีสิทธิ์ (fail closed)
    return null;
  }
  const data = await res.json();
  if (!data || data.left === true) return null;
  return data;
}

/** Express middleware — ตรวจ token + membership ก่อนเข้า ClickUp routes */
function createClickUpAuthMiddleware(env = process.env) {
  const required = env.CLICKUP_REQUIRE_AUTH === "1";
  let warned = false;
  return async function clickUpAuth(req, _res, next) {
    if (!required) {
      if (!warned) {
        warned = true;
        console.warn(
          "[auth] CLICKUP_REQUIRE_AUTH ยังปิดอยู่ — ClickUp endpoints รับ request ที่ไม่ได้ยืนยัน (พฤติกรรมเดิม)"
        );
      }
      return next();
    }
    try {
      const auth = req.body && req.body.auth;
      if (!auth || !auth.idToken || !auth.roomId) {
        throw Object.assign(new Error("ต้องแนบ auth.idToken + auth.roomId"), { status: 401 });
      }
      const decoded = await verifyIdToken(auth.idToken, env);
      if (auth.uid && auth.uid !== decoded.uid) {
        throw Object.assign(new Error("uid ที่แจ้งไม่ตรงกับ token"), { status: 403 });
      }
      const member = await readRoomMember(auth.roomId, decoded.uid, auth.idToken, env);
      if (!member) {
        throw Object.assign(new Error("คุณไม่ได้อยู่ในห้องนี้ (หรือออกไปแล้ว)"), { status: 403 });
      }
      // ให้ route ถัดไป (และ per-key check ในอนาคต) ใช้ต่อ
      req.permissionSession = {
        uid: decoded.uid,
        roomId: auth.roomId,
        memberId: member.memberId ?? null,
        role: member.role ?? null,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = {
  verifyIdToken,
  readRoomMember,
  createClickUpAuthMiddleware,
  // export ให้ test เรียกภายใน (ไม่ผูก env สด)
  _internal: { fetchCerts, publicKeyFromPem, b64urlToBuf },
};
