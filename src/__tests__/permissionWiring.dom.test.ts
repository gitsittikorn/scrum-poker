// @vitest-environment happy-dom
// ROUND 2 §15 — Action handler authorization: ผู้ไม่มีสิทธิ์ต้องไม่ก่อ side effect
// (ไม่มี Firebase write / ไม่มี backend request / ไม่มี internal operation)
// โหลด markup จริงจาก index.html + mock Firebase + session แบบ configurable
import { describe, it, expect, beforeEach, vi } from "vitest";
import html from "../index.html?raw";

const h = vi.hoisted(() => {
  const onValueCallbacks = new Map<string, (snap: { val: () => unknown }) => void>();
  const fakeRef = (path: string) => ({ path });
  /** override ราย key ที่เทสตั้งเอง — ไม่ตั้ง = legacy semantics (ตาม role) */
  const permOverrides = new Map<string, boolean>();
  return { onValueCallbacks, fakeRef, permOverrides };
});

vi.mock("../firebase", () => ({
  db: {},
  ref: vi.fn((...parts: unknown[]) =>
    h.fakeRef(parts.filter((p) => typeof p === "string").join("/")),
  ),
  onValue: vi.fn((r: { path: string }, cb: (snap: { val: () => unknown }) => void) => {
    h.onValueCallbacks.set(r.path, cb);
  }),
  get: vi.fn(async () => ({ exists: () => false, val: () => null })),
  set: vi.fn(async () => {}),
  update: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  off: vi.fn(),
  push: vi.fn(() => ({ key: "push1" })),
  onDisconnect: vi.fn(() => ({ set: vi.fn(), remove: vi.fn(), cancel: vi.fn() })),
  serverTimestamp: vi.fn(() => 0),
  runTransaction: vi.fn(async () => ({ committed: true, snapshot: { val: () => null } })),
  query: vi.fn((r: unknown) => r),
  orderByKey: vi.fn((r: unknown) => r),
  limitToLast: vi.fn((r: unknown) => r),
}));

vi.mock("../ui", () => ({
  showToast: vi.fn(),
  showNotVotedModal: vi.fn(),
  showConfirmModal: vi.fn(),
}));
vi.mock("../chat", () => ({ sendSystemMessage: vi.fn(async () => {}) }));
vi.mock("../sounds", () => ({ playSound: vi.fn(), sendSound: vi.fn() }));

// session mock — legacy semantics + override ราย key จาก h.permOverrides
vi.mock("../permissions/session", async () => {
  const stateMod = await import("../state");
  const { PERMISSION_ENTRIES, normalizeTemplateRole } = await import("../permissions/registry");
  return {
    can: (key: string): boolean => {
      if (h.permOverrides.has(key)) return h.permOverrides.get(key)!;
      const entry = PERMISSION_ENTRIES.get(key as never);
      if (!entry) return false;
      if (stateMod.isRoomAdmin()) return entry.default.po;
      const role = normalizeTemplateRole(stateMod.state.currentRole);
      if (!role) return false;
      return entry.default[role];
    },
    initPermissionSession: vi.fn(),
    destroyPermissionSession: vi.fn(),
    onPermissionsChanged: vi.fn(() => () => {}),
  };
});

document.body.innerHTML = html
  .match(/<body>([\s\S]*)<\/body>/)![1]
  .replace(/<script[\s\S]*?<\/script>/g, "");

const { updateUI, handleReveal, handleVote, handleKick, renderCards, initPokerCardsListener } = await import("../voting");
const { state } = await import("../state");
const { btnReveal, btnReset, btnDeleteRoom, btnSaveClickup } = await import("../dom");
const firebase = await import("../firebase");
import type { RoomData, User } from "../types";

// เตรียมการ์ดโหวต (renderCards เรียกครั้งแรก + listener settings)
initPokerCardsListener();
renderCards();
const emitSetting = (path: string, val: unknown): void => {
  const cb = h.onValueCallbacks.get(path);
  if (cb) cb({ val: () => val });
};
emitSetting("settings/pokerCards", null);
emitSetting("settings/pokerCustomCard", true);

const user = (over: Partial<User> & Pick<User, "name" | "role">): User => ({
  vote: null,
  online: true,
  lastSeen: 0,
  realName: null,
  ...over,
});

const room = (users: Record<string, User>, over: Partial<RoomData> = {}): RoomData => ({
  createdAt: 0,
  revealed: false,
  locked: false,
  autoUnlockSeconds: 30,
  activeTask: null,
  users,
  ...over,
});

const me = { uid: "dev1", name: "Tien", realName: "Tien", memberId: "m1" };

beforeEach(() => {
  vi.clearAllMocks();
  h.permOverrides.clear();
  state.currentRoom = "Kitsune";
  state.currentRole = "dev";
  state.currentUid = me.uid;
  state.currentUser = me;
  state.selectedCard = null;
});

describe("updateUI — ปุ่มแยกตามสิทธิ์ราย action", () => {
  it("Dev ไม่มีสิทธิ์ admin (default) → ซ่อน Reveal/Reset/ลบห้อง + ไม่มีปุ่มเตะ", () => {
    updateUI(room({ [me.uid]: user({ name: me.name, role: "dev" }) }));
    expect(btnReveal.style.display).toBe("none");
    expect(btnReset.style.display).toBe("none");
    expect(btnDeleteRoom.style.display).toBe("none");
    expect(document.querySelector(".btn-kick")).toBeNull();
  });

  it("โดน grant ราย action (override) → ปุ่มนั้นโผล่เฉพาะตัว", () => {
    h.permOverrides.set("voting_reveal", true);
    updateUI(room({ [me.uid]: user({ name: me.name, role: "dev" }) }));
    expect(btnReveal.style.display).toBe("");
    expect(btnReset.style.display).toBe("none"); // ยังไม่ได้ grant reset
    expect(btnDeleteRoom.style.display).toBe("none");
  });

  it("grant เตะรายห้อง → ปุ่มเตะโผล่บนการ์ดคนอื่น (ไม่โผล่บนการ์ดตัวเอง)", () => {
    h.permOverrides.set("room_kick_member", true);
    updateUI(
      room({
        [me.uid]: user({ name: me.name, role: "dev" }),
        dev2: user({ name: "Cing", role: "dev" }),
      }),
    );
    const kickBtns = document.querySelectorAll(".btn-kick");
    expect(kickBtns.length).toBe(1); // เฉพาะการ์ด dev2
  });

  it("ปุ่มบันทึก ClickUp แสดงตาม clickup_save_points + เงื่อนไขห้อง (reveal + task)", () => {
    const taskRoom = room(
      { [me.uid]: user({ name: me.name, role: "dev" }) },
      {
        revealed: true,
        activeTask: {
          taskId: "t1",
          name: "Card",
          url: "https://x",
          setBy: "PO",
          timestamp: 0,
        },
      },
    );
    // ไม่มีสิทธิ์ → ซ่อนแม้ครบเงื่อนไข
    updateUI(taskRoom);
    expect(btnSaveClickup.style.display).toBe("none");
    // มีสิทธิ์ → แสดง
    h.permOverrides.set("clickup_save_points", true);
    updateUI(taskRoom);
    expect(btnSaveClickup.style.display).toBe("");
  });

  it("deny โหวตรายคน → การ์ดโหวตถูก disable", () => {
    h.permOverrides.set("voting_vote", false);
    updateUI(room({ [me.uid]: user({ name: me.name, role: "dev" }) }));
    const card = document.querySelector(".poker-card");
    expect(card?.classList.contains("disabled")).toBe(true);
  });
});

describe("handler ไม่มีสิทธิ์ = ไม่มี side effect", () => {
  it("handleReveal ไม่มีสิทธิ์ → ไม่อ่าน/ไม่เขียน Firebase เลย", async () => {
    await handleReveal();
    expect(vi.mocked(firebase.get).mock.calls.length).toBe(0);
    expect(vi.mocked(firebase.update).mock.calls.length).toBe(0);
  });

  it("handleKick ไม่มีสิทธิ์ → ไม่เขียน kicked", async () => {
    await handleKick("dev2", "Cing");
    expect(vi.mocked(firebase.update).mock.calls.length).toBe(0);
  });

  it("handleVote โดน deny → ไม่เขียน vote (และ toast บอกเหตุผล)", async () => {
    h.permOverrides.set("voting_vote", false);
    // voteBlocked อ่านห้องก่อน — get ตอบห้องปกติ (ไม่ล็อก)
    vi.mocked(firebase.get).mockImplementation(
      async () =>
        ({
          exists: () => true,
          val: () => ({ locked: false, users: {} }),
        }) as unknown as Awaited<ReturnType<typeof firebase.get>>,
    );
    await handleVote("5");
    expect(vi.mocked(firebase.set).mock.calls.length).toBe(0);
    const { showToast } = await import("../ui");
    expect(vi.mocked(showToast).mock.calls.some((c) => String(c[0]).includes("ไม่มีสิทธิ์"))).toBe(true);
  });

  it("handleVote มีสิทธิ์ → เขียน vote ตามปกติ (regression)", async () => {
    vi.mocked(firebase.get).mockImplementation(
      async () =>
        ({
          exists: () => true,
          val: () => ({ locked: false, users: {} }),
        }) as unknown as Awaited<ReturnType<typeof firebase.get>>,
    );
    await handleVote("5");
    expect(vi.mocked(firebase.set).mock.calls.length).toBe(1);
  });
});

describe("สิทธิ์เปลี่ยน real-time (grant กลางห้อง)", () => {
  it("grant reveal ระหว่างอยู่ในห้อง → ปุ่มโผล่หลัง updateUI รอบถัดไป", () => {
    const data = room({ [me.uid]: user({ name: me.name, role: "dev" }) });
    updateUI(data);
    expect(btnReveal.style.display).toBe("none");
    h.permOverrides.set("voting_reveal", true); // super admin กด save ตอนนี้
    updateUI(data); // onPermissionsChanged → rerenderFromLastRoomData → updateUI
    expect(btnReveal.style.display).toBe("");
  });

  it("revoke กลางห้อง → ปุ่มหาย + handler ปฏิเสธ", async () => {
    h.permOverrides.set("voting_reveal", true);
    const data = room({ [me.uid]: user({ name: me.name, role: "dev" }) });
    updateUI(data);
    expect(btnReveal.style.display).toBe("");
    h.permOverrides.set("voting_reveal", false); // revoke
    updateUI(data);
    expect(btnReveal.style.display).toBe("none");
    await handleReveal(); // ไม่มีสิทธิ์แล้ว — ต้องปฏิเสธ
    expect(vi.mocked(firebase.get).mock.calls.length).toBe(0);
  });
});
