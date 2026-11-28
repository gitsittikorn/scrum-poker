// @vitest-environment happy-dom
// Custom Rooms — super admin เพิ่มห้องเองผ่านหน้าเว็บ (unit + DOM integration)
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const listeners = new Map<
    string,
    { cb: (snap: { val: () => unknown }) => void; err: (e: Error) => void }
  >();
  return {
    listeners,
    setCalls: [] as { path: string; value: unknown }[],
    removeCalls: [] as string[],
    toasts: [] as string[],
  };
});

vi.mock("../firebase", () => ({
  db: {},
  ref: vi.fn((...parts: unknown[]) => ({ path: parts.filter((p) => typeof p === "string").join("/") })),
  onValue: vi.fn(
    (r: { path: string }, cb: (snap: { val: () => unknown }) => void, err: (e: Error) => void) => {
      h.listeners.set(r.path, { cb, err });
    },
  ),
  off: vi.fn((r: { path: string }) => {
    h.listeners.delete(r.path);
  }),
  get: vi.fn(async () => ({ exists: () => false, val: () => null })),
  set: vi.fn(async (r: { path: string }, value: unknown) => {
    h.setCalls.push({ path: r.path, value });
  }),
  update: vi.fn(async () => {}),
  remove: vi.fn(async (r: { path: string }) => {
    h.removeCalls.push(r.path);
  }),
  push: vi.fn(() => ({ key: "push1" })),
  onDisconnect: vi.fn(() => ({ set: vi.fn(), remove: vi.fn(), cancel: vi.fn() })),
  serverTimestamp: vi.fn(() => 0),
}));

vi.mock("../ui", () => ({
  showToast: vi.fn((msg: string) => h.toasts.push(msg)),
}));

let rooms: typeof import("../customRooms");

beforeEach(async () => {
  vi.clearAllMocks();
  h.listeners.clear();
  h.setCalls = [];
  h.removeCalls = [];
  h.toasts = [];
  localStorage.clear();
  vi.resetModules();
  rooms = await import("../customRooms");
});

const emit = (value: unknown): void => {
  const l = h.listeners.get("settings/customRooms");
  if (!l) throw new Error("no customRooms listener");
  l.cb({ val: () => value });
};

describe("listener + sanitize (ค่าจาก DB เป็น untrusted)", () => {
  it("init แล้วฟัง settings/customRooms", () => {
    rooms.initCustomRoomsListener();
    expect(h.listeners.has("settings/customRooms")).toBe(true);
  });

  it("snapshot ถูก sanitize: รหัส invalid ตัดทิ้ง · label ว่าง fallback เป็น code · requireMember บังคับ boolean", () => {
    rooms.initCustomRoomsListener();
    emit({
      Sprint2: { label: "🚀 Sprint 2", requireMember: true },
      "ห้องไทย": { label: "x", requireMember: true }, // รหัสไม่ผ่าน pattern → ตัดทิ้ง (ไม่ grant อะไรเพิ่ม)
      BadLabel: { label: "   ", requireMember: false }, // label ว่าง → fallback code
      NotBool: { label: "ok", requireMember: "yes" }, // → false
      Junk: "not-an-object", // ตัด
    });
    const list = rooms.getCustomRooms();
    // NotBool ถูกเก็บไว้แบบ fail-safe (requireMember=false — ค่า invalid ไม่ grant อะไร)
    expect(list.map((r) => r.code)).toEqual(["Sprint2", "BadLabel", "NotBool"]);
    const sprint2 = rooms.getCustomRoom("Sprint2");
    expect(sprint2?.label).toBe("🚀 Sprint 2");
    expect(sprint2?.requireMember).toBe(true);
    expect(rooms.getCustomRoom("BadLabel")?.label).toBe("BadLabel");
    expect(rooms.getCustomRoom("NotBool")?.requireMember).toBe(false);
    expect(rooms.getCustomRoom("Junk")).toBeNull();
    expect(rooms.getCustomRoom("ห้องไทย")).toBeNull();
  });

  it("cache ลง localStorage ให้โหลดครั้งถัดไปเห็นทันที (stale-while-revalidate)", () => {
    rooms.initCustomRoomsListener();
    emit({ Sprint2: { label: "🚀 Sprint 2", requireMember: true } });
    expect(localStorage.getItem("scrum-poker-custom-rooms-cache")).toContain("Sprint2");
  });

  it("onCustomRoomsChanged แจ้งเตือนเมื่อรายชื่อห้องเปลี่ยน", () => {
    const cb = vi.fn();
    const unsub = rooms.onCustomRoomsChanged(cb);
    rooms.initCustomRoomsListener();
    emit(null);
    expect(cb).toHaveBeenCalled();
    unsub();
  });
});

describe("isRealNameRoom — ห้องบังคับเลือกชื่อสมาชิก", () => {
  it("ห้อง poker เดิม = true · TQM/Wheel = false", () => {
    rooms.initCustomRoomsListener();
    emit(null);
    expect(rooms.isRealNameRoom("Kitsune")).toBe(true);
    expect(rooms.isRealNameRoom("ColdJiab")).toBe(true);
    expect(rooms.isRealNameRoom("TQM1")).toBe(false);
    expect(rooms.isRealNameRoom("Wheel")).toBe(false);
  });

  it("ห้อง custom ตาม flag requireMember", () => {
    rooms.initCustomRoomsListener();
    emit({
      MemberRoom: { label: "A", requireMember: true },
      FreeRoom: { label: "B", requireMember: false },
    });
    expect(rooms.isRealNameRoom("MemberRoom")).toBe(true);
    expect(rooms.isRealNameRoom("FreeRoom")).toBe(false);
  });
});

describe("validateRoomCode + addCustomRoom", () => {
  beforeEach(() => {
    rooms.initCustomRoomsListener();
    emit(null);
  });

  it("ปฏิเสธ: ว่าง / อักษรต้องห้าม / สั้น-ยาวเกิน / reserved / ชนห้องเดิม / ชน custom ที่มีอยู่", () => {
    expect(rooms.validateRoomCode("")).toBeTruthy();
    expect(rooms.validateRoomCode("ห้องไทย")).toBeTruthy();
    expect(rooms.validateRoomCode("has space")).toBeTruthy();
    expect(rooms.validateRoomCode("a")).toBeTruthy();
    expect(rooms.validateRoomCode("a".repeat(21))).toBeTruthy();
    expect(rooms.validateRoomCode("admin")).toContain("ระบบ");
    expect(rooms.validateRoomCode("Wheel")).toContain("ระบบ");
    expect(rooms.validateRoomCode("Kitsune")).toContain("เดิม");
    emit({ Sprint2: { label: "S", requireMember: false } });
    expect(rooms.validateRoomCode("Sprint2")).toContain("อยู่แล้ว");
    expect(rooms.validateRoomCode("Sprint3")).toBeNull();
  });

  it("รหัสไม่ผ่าน → ไม่เขียน DB + toast เตือน", async () => {
    const ok = await rooms.addCustomRoom("Kitsune", "ซ้ำ", false);
    expect(ok).toBe(false);
    expect(h.setCalls.length).toBe(0);
    expect(h.toasts[h.toasts.length - 1]).toContain("เดิม");
  });

  it("รหัสผ่าน → set ที่ settings/customRooms/{code} (label ว่าง fallback เป็น code, ตัด 30 ตัว)", async () => {
    const ok = await rooms.addCustomRoom("Sprint2", "  🚀 Sprint 2  ", true);
    expect(ok).toBe(true);
    expect(h.setCalls.length).toBe(1);
    expect(h.setCalls[0].path).toBe("settings/customRooms/Sprint2");
    expect(h.setCalls[0].value).toEqual({ label: "🚀 Sprint 2", requireMember: true });

    const ok2 = await rooms.addCustomRoom("Bare", "", false);
    expect(ok2).toBe(true);
    expect(h.setCalls[1].value).toEqual({ label: "Bare", requireMember: false });
  });

  it("deleteCustomRoom → remove ที่ path ของห้องนั้น", async () => {
    await rooms.deleteCustomRoom("Sprint2");
    expect(h.removeCalls).toEqual(["settings/customRooms/Sprint2"]);
  });
});

describe("syncRoomSelect — เติม/ถอด option ห้อง custom ใน dropdown หน้าแรก", () => {
  const buildSelect = (): HTMLSelectElement => {
    const sel = document.createElement("select");
    sel.id = "room-select";
    for (const [value, text] of [
      ["", "-- เลือกห้อง --"],
      ["Kitsune", "Kitsune"],
      ["TQM1", "TQM 1"],
      ["Wheel", "Wheel"],
    ]) {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
    }
    const admin = document.createElement("option");
    admin.id = "admin-room-option";
    admin.value = "admin";
    admin.style.display = "none";
    sel.appendChild(admin);
    return sel;
  };

  it("เพิ่ม option custom ก่อน 🛡️ Admin + ติด data-custom-room + ไม่แตะ option เดิม", () => {
    const sel = buildSelect();
    rooms.syncRoomSelect(sel, [
      { code: "Sprint2", label: "🚀 Sprint 2", requireMember: true },
      { code: "Bare", label: "Bare", requireMember: false },
    ]);
    const customs = [...sel.querySelectorAll<HTMLOptionElement>("option[data-custom-room]")];
    expect(customs.map((o) => o.value)).toEqual(["Sprint2", "Bare"]);
    // อยู่ก่อน admin option (ต่อท้ายหลัง Wheel)
    expect(sel.options[sel.options.length - 3].value).toBe("Sprint2");
    expect(sel.options[sel.options.length - 2].value).toBe("Bare");
    expect(sel.options[sel.options.length - 1].value).toBe("admin");
    // option เดิมครบ
    expect([...sel.options].some((o) => o.value === "Kitsune")).toBe(true);
    expect([...sel.options].some((o) => o.value === "Wheel")).toBe(true);
    expect(sel.options.length).toBe(7);
  });

  it("custom ที่ถูกลบ → option หาย + selection กลับ -- เลือกห้อง --", () => {
    const sel = buildSelect();
    rooms.syncRoomSelect(sel, [{ code: "Sprint2", label: "S2", requireMember: true }]);
    sel.value = "Sprint2";
    rooms.syncRoomSelect(sel, []); // ห้องถูกลบ
    expect([...sel.querySelectorAll("option[data-custom-room]")].length).toBe(0);
    expect(sel.value).toBe("");
  });

  it("คง selection เดิมไว้เมื่อ re-sync แล้วห้องนั้นยังอยู่", () => {
    const sel = buildSelect();
    sel.value = "Kitsune";
    rooms.syncRoomSelect(sel, [{ code: "Sprint2", label: "S2", requireMember: true }]);
    expect(sel.value).toBe("Kitsune");
    sel.value = "Sprint2";
    rooms.syncRoomSelect(sel, [{ code: "Sprint2", label: "S2 ใหม่", requireMember: true }]);
    expect(sel.value).toBe("Sprint2");
    expect(sel.options[sel.options.length - 2].textContent).toBe("S2 ใหม่");
  });

  it("ไม่มี admin option (บาง context) → ต่อท้ายได้ปกติ", () => {
    const sel = buildSelect();
    sel.querySelector("#admin-room-option")?.remove();
    rooms.syncRoomSelect(sel, [{ code: "X1", label: "X", requireMember: false }]);
    expect(sel.options[sel.options.length - 1].value).toBe("X1");
  });
});
