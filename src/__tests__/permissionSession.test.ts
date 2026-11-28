// Integration tests ของ Permission Session + Store — ROUND 1 §18
// (mock Firebase listener — จำลอง snapshot ผ่าน callback ที่ onValue เก็บไว้)
// ครอบคลุม: real-time update, legacy deputy cutover, fail-closed, listener
// lifecycle, room switch, permission revocation
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const listeners = new Map<
    string,
    { cb: (snap: { val: () => unknown; exists: () => boolean }) => void; err: (e: Error) => void }
  >();
  return { listeners };
});

vi.mock("../firebase", () => ({
  db: {},
  ref: vi.fn((...parts: unknown[]) => ({ path: parts.filter((p) => typeof p === "string").join("/") })),
  onValue: vi.fn((r: { path: string }, cb: (snap: { val: () => unknown; exists: () => boolean }) => void, err: (e: Error) => void) => {
    h.listeners.set(r.path, { cb, err });
  }),
  off: vi.fn((r: { path: string }) => {
    h.listeners.delete(r.path);
  }),
  get: vi.fn(async () => ({ exists: () => false, val: () => null })),
  set: vi.fn(async () => {}),
  update: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  push: vi.fn(() => ({ key: "push1" })),
  runTransaction: vi.fn(async () => ({ committed: true, snapshot: { val: () => null } })),
  serverTimestamp: vi.fn(() => 0),
  query: vi.fn((r: unknown) => r),
  orderByKey: vi.fn((r: unknown) => r),
  limitToLast: vi.fn((r: unknown) => r),
}));

const session = await import("../permissions/session");
const { state } = await import("../state");

/** จำลอง Firebase push snapshot เข้า listener ของ path นั้น */
const emit = (path: string, value: unknown): void => {
  const l = h.listeners.get(path);
  if (!l) throw new Error(`no listener on ${path} (have: ${[...h.listeners.keys()].join(", ")})`);
  l.cb({
    val: () => value,
    exists: () => value !== null && value !== undefined,
  });
};
const emitError = (path: string): void => {
  const l = h.listeners.get(path);
  if (!l) throw new Error(`no listener on ${path}`);
  l.err(new Error("mock network error"));
};

const REVEAL = "voting_reveal" as const;
const KICK = "room_kick_member" as const;
const VOTE = "voting_vote" as const;

beforeEach(() => {
  vi.clearAllMocks();
  session.destroyPermissionSession();
  state.currentRole = null;
  state.currentUser = null;
  state.currentUid = null;
});

describe("initPermissionSession — listener + lifecycle", () => {
  it("init แล้วฟัง profile ของตัวเอง + role templates + cutover flag", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    expect(h.listeners.has("admin/memberPermissions/m1")).toBe(true);
    expect(h.listeners.has("admin/rolePermissions")).toBe(true);
    expect(h.listeners.has("admin/permissionMigrations/deputy/completedAt")).toBe(true);
  });

  it("ไม่ได้อยู่ห้อง → can() = false ทุกอย่าง (แม้ PO)", () => {
    expect(session.can(REVEAL)).toBe(false);
    expect(session.can("chat_send")).toBe(false);
  });

  it("memberId null (ห้อง Wheel/TQM) → ไม่ฟัง profile ใช้ default ตาม role", () => {
    session.initPermissionSession({ roomId: "TQM1", actualRole: "dev", memberId: null });
    expect([...h.listeners.keys()].some((p) => p.startsWith("admin/memberPermissions/"))).toBe(false);
    expect(session.can(REVEAL)).toBe(false); // dev default
    expect(session.can("chat_send")).toBe(true);
  });

  it("destroy ถอน listener ของ session (กัน stacking ตอน switch room)", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    expect(h.listeners.has("admin/memberPermissions/m1")).toBe(true);
    expect(h.listeners.has("admin/permissionMigrations/deputy/completedAt")).toBe(true);
    session.destroyPermissionSession();
    // listener ราย session ถูกถอน — (role templates เป็น singleton แชร์ทั้งแอป
    // จึงยังอยู่ได้ ไม่นับเป็น leak ของ session)
    expect(h.listeners.has("admin/memberPermissions/m1")).toBe(false);
    expect(h.listeners.has("admin/permissionMigrations/deputy/completedAt")).toBe(false);
  });

  it("init ซ้ำ (switch room) ไม่ทิ้ง listener ห้องเก่าค้าง — ไม่มี permission leakage", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "po", memberId: "m1" });
    emit("admin/memberPermissions/m1", null);
    const before = h.listeners.size;
    session.initPermissionSession({ roomId: "Phoenix", actualRole: "dev", memberId: "m1" });
    // จำนวน listener เท่าเดิม (ถอนเก่าก่อนต่อใหม่) และ can() ตามห้องใหม่
    expect(h.listeners.size).toBe(before);
    expect(session.can(REVEAL)).toBe(false); // dev ใน Phoenix
  });
});

describe("real-time permission update", () => {
  it("super admin grant Reveal ระหว่างอยู่ในห้อง → can() เปลี่ยนทันทีไม่ต้อง refresh", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/rolePermissions", null);
    emit("admin/memberPermissions/m1", null);
    expect(session.can(REVEAL)).toBe(false);
    // super admin ตั้ง accessRole po + ยังไม่มี override
    emit("admin/memberPermissions/m1", { accessRole: "po", updatedAt: 1 });
    expect(session.can(REVEAL)).toBe(true);
  });

  it("revoke กลางห้อง → can() กลับเป็น false ทันที", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/memberPermissions/m1", { accessRole: "po", updatedAt: 1 });
    expect(session.can(REVEAL)).toBe(true);
    // revoke = ลบ profile (super admin กดล้าง) → กลับ default dev
    emit("admin/memberPermissions/m1", null);
    expect(session.can(REVEAL)).toBe(false);
  });

  it("แก้ role template แล้วสมาชิก inherit ได้ค่าใหม่ทันที", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/memberPermissions/m1", null);
    expect(session.can(REVEAL)).toBe(false);
    // super admin เปิด reveal ให้ dev ทั้ง role ผ่าน template
    emit("admin/rolePermissions", { dev: { voting_reveal: true } });
    expect(session.can(REVEAL)).toBe(true);
  });

  it("onPermissionsChanged แจ้งเตือนเมื่อสิทธิ์เปลี่ยน (UI re-render hook)", () => {
    const cb = vi.fn();
    const unsub = session.onPermissionsChanged(cb);
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/memberPermissions/m1", { accessRole: "po" });
    expect(cb).toHaveBeenCalled();
    unsub();
  });
});

describe("fail-closed ตอนโหลดไม่ได้", () => {
  it("profile listener error → resolve ด้วย audited default เท่านั้น (ไม่ grant เพิ่ม)", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/rolePermissions", null);
    emitError("admin/memberPermissions/m1");
    expect(session.can(REVEAL)).toBe(false); // dev default — fail closed
    expect(session.can("chat_send")).toBe(true); // default-allow ยังทำงานตามปกติ (ไม่ brick แอป)
  });

  it("templates listener error → template ถูกมองเป็นไม่มี (default)", () => {
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/memberPermissions/m1", null);
    emitError("admin/rolePermissions");
    expect(session.can(REVEAL)).toBe(false);
  });
});

describe("legacy deputy cutover (Dev Cing)", () => {
  const deputyName = "Cing"; // ตาม PO_DEPUTY_REAL_NAMES ใน constants.ts

  function joinAsDeputy(role = "dev"): void {
    state.currentRole = role;
    state.currentUid = "deputy-uid";
    state.currentUser = { uid: "deputy-uid", name: "ชื่อเล่นอะไรก็ได้", realName: deputyName, memberId: "m-cing" };
    session.initPermissionSession({ roomId: "Kitsune", actualRole: role, memberId: "m-cing" });
    emit("admin/rolePermissions", null);
  }

  it("deputy เดิมที่ยังไม่มี profile → ได้สิทธิ์เท่า PO (backward compat ก่อน migration)", () => {
    joinAsDeputy();
    emit("admin/memberPermissions/m-cing", null);
    expect(session.can(REVEAL)).toBe(true);
    expect(session.can(KICK)).toBe(true);
    expect(session.can("clickup_save_points")).toBe(true);
  });

  it("deputy ยังโหวตในฐานะ Dev ได้ (access po ไม่แตะสิทธิ์โหวต)", () => {
    joinAsDeputy();
    emit("admin/memberPermissions/m-cing", null);
    expect(session.can(VOTE)).toBe(true);
    expect(session.resolveForCurrentSession(VOTE).templateRole).toBe("dev");
  });

  it("พอมี profile แล้ว legacy ถูกเพิกเฉย — revoke ได้ผ่าน super admin", () => {
    joinAsDeputy();
    // super admin สร้าง profile ให้ (เช่น accessRole dev = ไม่มีสิทธิ์พิเศษ)
    emit("admin/memberPermissions/m-cing", { accessRole: "dev", updatedAt: 1 });
    expect(session.can(REVEAL)).toBe(false);
    expect(session.can(KICK)).toBe(false);
  });

  it("profile ที่มี override deny ชัดเจน — legacy ไม่สามารถ bypass explicit deny", () => {
    joinAsDeputy();
    emit("admin/memberPermissions/m-cing", { global: { voting_reveal: false }, updatedAt: 1 });
    expect(session.can(REVEAL)).toBe(false);
  });

  it("cutover flag (migration เสร็จ) → legacy path ปิดถาวรแม้ไม่มี profile", () => {
    joinAsDeputy();
    emit("admin/memberPermissions/m-cing", null);
    expect(session.can(REVEAL)).toBe(true); // ยังใช้ได้ก่อน cutover
    emit("admin/permissionMigrations/deputy/completedAt", 12345);
    expect(session.can(REVEAL)).toBe(false); // ปิดหลัง cutover
  });

  it("deputy เดิมต้อง join ด้วย role dev เท่านั้น (QA/UX ชื่อตรงก็ไม่ได้สิทธิ์)", () => {
    joinAsDeputy("qa");
    emit("admin/memberPermissions/m-cing", null);
    expect(session.can(REVEAL)).toBe(false);
  });
});

describe("per-room ผ่าน session", () => {
  it("override รายห้องทำงาน: Kitsune allow, Phoenix deny", () => {
    state.currentRole = "dev";
    state.currentUid = "u1";
    state.currentUser = { uid: "u1", name: "Tien", realName: "Tien", memberId: "m1" };
    session.initPermissionSession({ roomId: "Kitsune", actualRole: "dev", memberId: "m1" });
    emit("admin/rolePermissions", null);
    emit("admin/memberPermissions/m1", {
      accessRole: "po",
      global: { room_kick_member: false },
      rooms: { Kitsune: { overrides: { room_kick_member: true } } },
      updatedAt: 1,
    });
    expect(session.can(KICK)).toBe(true); // Kitsune: room allow
    // ย้ายห้อง → listener ใหม่ + resolve ตาม Phoenix: global deny
    session.initPermissionSession({ roomId: "Phoenix", actualRole: "dev", memberId: "m1" });
    emit("admin/rolePermissions", null);
    emit("admin/memberPermissions/m1", {
      accessRole: "po",
      global: { room_kick_member: false },
      rooms: { Kitsune: { overrides: { room_kick_member: true } } },
      updatedAt: 1,
    });
    expect(session.can(KICK)).toBe(false); // Phoenix: global deny ยังมีผล
  });
});
