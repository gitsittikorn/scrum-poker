// @vitest-environment happy-dom
// Integration test ระดับ DOM ของ Permission Modal + Role Templates pane — ROUND 1 §18
// mock Firebase + ui + members — โครงสร้างตาม pattern updateUI.dom.test.ts
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const listeners = new Map<
    string,
    { cb: (snap: { val: () => unknown; exists: () => boolean }) => void; err: (e: Error) => void }
  >();
  /** ค่าที่ runTransaction จะตอบ (แก้ได้ต่อเคส) */
  const txResult: { committed: boolean; snapshotVal: () => unknown } = {
    committed: true,
    snapshotVal: () => null,
  };
  const updates: Record<string, unknown> = {};
  return { listeners, txResult, updates };
});

vi.mock("../firebase", () => ({
  db: {},
  ref: vi.fn((...parts: unknown[]) => ({ path: parts.filter((p) => typeof p === "string").join("/") })),
  onValue: vi.fn(
    (r: { path: string }, cb: (snap: { val: () => unknown; exists: () => boolean }) => void, err: (e: Error) => void) => {
      h.listeners.set(r.path, { cb, err });
    },
  ),
  off: vi.fn((r: { path: string }) => {
    h.listeners.delete(r.path);
  }),
  get: vi.fn(async (r: { path: string }) => {
    // ตอบค่าจาก map ที่เทสจัดการ (เช่น updatedAt) — ไม่มี = absent
    const v = h.updates[r.path];
    return { exists: () => v !== undefined, val: () => v ?? null };
  }),
  set: vi.fn(async () => {}),
  update: vi.fn(async (r: { path: string } | unknown, paths?: Record<string, unknown>) => {
    if (paths) Object.assign(h.updates, paths); // multi-path update (audit log)
    return;
  }),
  remove: vi.fn(async () => {}),
  push: vi.fn((...parts: unknown[]) => ({ key: `push-${h.listeners.size}-${Math.random().toString(36).slice(2, 6)}`, path: parts.filter((p) => typeof p === "string").join("/") })),
  runTransaction: vi.fn(async () => ({ committed: h.txResult.committed, snapshot: { val: h.txResult.snapshotVal } })),
  serverTimestamp: vi.fn(() => 424242),
  query: vi.fn((r: unknown) => r),
  orderByKey: vi.fn((r: unknown) => r),
  limitToLast: vi.fn((r: unknown) => r),
}));

vi.mock("../ui", () => ({
  showToast: vi.fn(),
  showConfirmModal: vi.fn(),
}));

// โมดูลที่มี singleton state (store cache/listener) — import ใหม่ทุกเคสผ่าน
// vi.resetModules กัน state ค้างข้ามเคส (mock factory ยังถูกใช้ต่อเหมือนเดิม)
let adminUi: typeof import("../permissions/adminUi");
let PERMISSION_REGISTRY: typeof import("../permissions/registry").PERMISSION_REGISTRY;
let state: typeof import("../state").state;

beforeEach(async () => {
  vi.clearAllMocks();
  h.listeners.clear();
  h.updates = {};
  h.txResult.committed = true;
  h.txResult.snapshotVal = () => ({ updatedAt: 424242, updatedBy: "admin889" });
  // โหลดโมดูลใหม่ทุกเคส — store มี singleton cache/listener ที่ต้องเริ่มสะอาด
  vi.resetModules();
  adminUi = await import("../permissions/adminUi");
  PERMISSION_REGISTRY = (await import("../permissions/registry")).PERMISSION_REGISTRY;
  state = (await import("../state")).state;
  // modal เก่าจากเคสก่อนต้องไม่ค้างใน DOM
  document.getElementById("permission-modal")?.remove();
  state.currentUid = "admin-uid";
  state.currentUser = { uid: "admin-uid", name: "admin889", realName: null, memberId: null };
});

/** จำลอง snapshot จาก Firebase */
const emit = (path: string, value: unknown): void => {
  const l = h.listeners.get(path);
  if (!l) throw new Error(`no listener on ${path} (have: ${[...h.listeners.keys()].join(", ")})`);
  l.cb({ val: () => value, exists: () => value !== null && value !== undefined });
};

const MEMBER = { name: "Cing", role: "dev" as const };
const MEMBER_ID = "m-cing";

/** เปิด modal — default ขยายราย action ย่อยให้แล้ว (เคสที่ต้องยืนยันสถานะยุบส่ง false) */
const openModal = (expand = true): HTMLElement => {
  adminUi.openMemberPermissionModal(MEMBER_ID, MEMBER);
  const overlay = document.getElementById("permission-modal");
  if (!overlay) throw new Error("modal not mounted");
  // จำลอง snapshot แรกของ listener ทั้งสอง (cache sync emit แล้วในตัว store)
  emit("admin/rolePermissions", null);
  emit("admin/memberPermissions", null);
  if (expand) expandDetails(overlay);
  return overlay;
};

const rowByAction = (overlay: HTMLElement, actionName: string): HTMLElement => {
  const rows = Array.from(overlay.querySelectorAll<HTMLElement>(".perm-pane:not(.hidden) .perm-row"));
  const row = rows.find((r) => r.querySelector(".perm-row-title")?.textContent === actionName);
  if (!row) throw new Error(`no perm-row for ${actionName}`);
  return row;
};

/** กดปุ่ม tri-state (สืบทอด/allow/deny) ของ action ใน scope ที่กำลังแสดง */
const setState = (overlay: HTMLElement, actionName: string, state: string): void => {
  rowByAction(overlay, actionName)
    .querySelector<HTMLButtonElement>(`.perm-tri-btn[data-state="${state}"]`)!
    .click();
};

/** อ่านค่า tri-state ที่ active อยู่ (inherit/allow/deny) */
const activeState = (overlay: HTMLElement, actionName: string): string =>
  rowByAction(overlay, actionName).querySelector(".perm-tri-btn.active")?.getAttribute("data-state") ?? "?";

const changeSelect = (sel: HTMLSelectElement, value: string): void => {
  sel.value = value;
  sel.dispatchEvent(new Event("change", { bubbles: true }));
};

/** กดปุ่ม "รายละเอียด" — ขยายราย action ย่อยของทุกกลุ่ม (default ยุบเห็นแค่กลุ่ม) */
const expandDetails = (overlay: HTMLElement): void => {
  overlay.querySelector<HTMLButtonElement>(".perm-expand-btn")!.click();
};

/** flush microtasks จน chain ของ get → transaction → catch ทำงานเสร็จ */
const flushAsync = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};

describe("Member Permission Modal", () => {
  it("เปิด modal ได้ — default ยุบเห็นแค่การ์ดกลุ่ม ขยายแล้วครบทุก action + actual role read-only", () => {
    const overlay = openModal(false);
    // default: เห็นเฉพาะหัวการ์ดกลุ่ม (ไม่มีราย action ย่อย)
    const cats = overlay.querySelectorAll(".perm-pane:not(.hidden) .perm-cat-header");
    expect(cats.length).toBeGreaterThan(5);
    expect(overlay.querySelectorAll(".perm-pane:not(.hidden) .perm-row").length).toBe(0);
    // กดขยาย → ครบทุก action
    expandDetails(overlay);
    expect(overlay.querySelectorAll(".perm-pane:not(.hidden) .perm-row").length).toBe(
      PERMISSION_REGISTRY.length,
    );
    expect(overlay.querySelector(".perm-meta-row")?.textContent).toContain("Actual Role");
    expect(overlay.querySelector(".perm-meta-row")?.textContent).toContain("Dev");
    overlay.remove();
  });

  it("effective + source: Dev ปกติเห็น reveal = ✗ จาก template dev", () => {
    const overlay = openModal();
    const row = rowByAction(overlay, "Reveal ผลโหวต");
    const eff = row.querySelector(".perm-effective")!;
    expect(eff.textContent).toContain("✗");
    expect(eff.textContent).toContain("Role จริง");
    overlay.remove();
  });

  it("ตั้ง Global Access Role = PO → effective เปลี่ยนเป็น ✓ (Global Access Role)", () => {
    const overlay = openModal();
    const accessSel = overlay.querySelector<HTMLSelectElement>(".perm-access-select");
    expect(accessSel).toBeTruthy();
    changeSelect(accessSel!, "po");
    const row = rowByAction(overlay, "Reveal ผลโหวต");
    expect(row.querySelector(".perm-effective")!.textContent).toContain("✓");
    expect(row.querySelector(".perm-effective")!.textContent).toContain("Global Access Role");
    overlay.remove();
  });

  it("action โหวตใช้ actual role เป็นฐาน แม้ตั้ง access PO", () => {
    const overlay = openModal();
    changeSelect(overlay.querySelector<HTMLSelectElement>(".perm-access-select")!, "po");
    const row = rowByAction(overlay, "โหวตการ์ด point");
    const eff = row.querySelector(".perm-effective")!;
    expect(eff.textContent).toContain("✓");
    expect(eff.textContent).toContain("Role จริง"); // ไม่ใช่ Global Access Role
    overlay.remove();
  });

  it("override deny บน action (explicit false ไม่หายไป) + save → runTransaction ครั้งเดียวพร้อม payload", async () => {
    const overlay = openModal();
    setState(overlay, "ส่งข้อความแชท", "deny");
    const saveBtn = overlay.querySelector<HTMLButtonElement>(".perm-footer .btn-primary")!;
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    const firebase = await import("../firebase");
    const calls = vi.mocked(firebase.runTransaction).mock.calls as unknown as unknown[];
    expect(calls.length).toBe(1);
    // payload ที่ transaction ได้รับ: global override chat_send=false + updatedAt/updatedBy
    const fnArg = (calls[0] as unknown[])[1] as (cur: unknown) => unknown;
    const payload = fnArg(null) as Record<string, unknown>;
    expect((payload.global as Record<string, unknown>).chat_send).toBe(false);
    expect(payload.updatedBy).toBe("admin889");
    overlay.remove();
  });

  it("double-click Save กดซ้อนไม่สร้าง transaction ซ้ำ", async () => {
    const overlay = openModal();
    setState(overlay, "ส่งข้อความแชท", "deny");
    const saveBtn = overlay.querySelector<HTMLButtonElement>(".perm-footer .btn-primary")!;
    saveBtn.click();
    saveBtn.click(); // กดซ้อนทันที
    await Promise.resolve();
    await Promise.resolve();
    const firebase = await import("../firebase");
    expect(vi.mocked(firebase.runTransaction).mock.calls.length).toBeLessThanOrEqual(1);
    overlay.remove();
  });

  it("ยังไม่แก้อะไรแล้วกด Save → ไม่เขียน DB", async () => {
    const overlay = openModal();
    overlay.querySelector<HTMLButtonElement>(".perm-footer .btn-primary")!.click();
    await Promise.resolve();
    const firebase = await import("../firebase");
    expect(vi.mocked(firebase.runTransaction).mock.calls.length).toBe(0);
    overlay.remove();
  });

  it("กด Cancel ตอนมี draft ไม่ได้ save → confirm ก่อน + ไม่มีการเขียน DB", async () => {
    const { showConfirmModal } = await import("../ui");
    const overlay = openModal();
    setState(overlay, "ส่งข้อความแชท", "deny");
    overlay.querySelector<HTMLButtonElement>(".btn-confirm-cancel")!.click();
    expect(vi.mocked(showConfirmModal).mock.calls.length).toBe(1);
    const firebase = await import("../firebase");
    expect(vi.mocked(firebase.runTransaction).mock.calls.length).toBe(0);
    overlay.remove();
  });

  it("save conflict (คนอื่นแก้พร้อมกัน) → แจ้ง + ไม่ทับของเก่า + เสนอโหลดค่าใหม่", async () => {
    const { showConfirmModal } = await import("../ui");
    h.txResult.committed = false; // transaction abort (updatedAt ไม่ตรง)
    const overlay = openModal();
    setState(overlay, "ส่งข้อความแชท", "deny");
    overlay.querySelector<HTMLButtonElement>(".perm-footer .btn-primary")!.click();
    await flushAsync();
    expect(vi.mocked(showConfirmModal).mock.calls.length).toBe(1);
    const opts = vi.mocked(showConfirmModal).mock.calls[0][0];
    expect(opts.title).toContain("พร้อมกัน");
    // draft ยังถูกเก็บ (ปุ่ม deny ยัง active)
    expect(activeState(overlay, "ส่งข้อความแชท")).toBe("deny");
    overlay.remove();
  });

  it("ล้าง Override รวมทั้งหมด → confirm แล้ว draft กลับสืบทอด", async () => {
    const { showConfirmModal } = await import("../ui");
    const overlay = openModal();
    changeSelect(overlay.querySelector<HTMLSelectElement>(".perm-access-select")!, "po");
    setState(overlay, "ส่งข้อความแชท", "deny");
    overlay.querySelector<HTMLButtonElement>(".btn-perm-reset")!.click();
    const opts = vi.mocked(showConfirmModal).mock.calls[vi.mocked(showConfirmModal).mock.calls.length - 1][0];
    opts.onConfirm?.(); // ผู้ใช้ยืนยัน
    expect(overlay.querySelector<HTMLSelectElement>(".perm-access-select")!.value).toBe("");
    expect(activeState(overlay, "ส่งข้อความแชท")).toBe("inherit");
    overlay.remove();
  });

  it("scope รายห้อง: เลือก Phoenix + override allow → payload มี rooms.Phoenix", async () => {
    const overlay = openModal();
    (overlay.querySelector(".perm-scope-tab:last-child") as HTMLButtonElement).click();
    const selects = overlay.querySelectorAll<HTMLSelectElement>(
      ".perm-pane:not(.hidden) .perm-access-row select",
    );
    // selects ใน room pane: [room, roomAccess]
    expect(selects.length).toBe(2);
    changeSelect(selects[0], "Phoenix");
    setState(overlay, "เตะสมาชิกออกจากห้อง", "allow");
    overlay.querySelector<HTMLButtonElement>(".perm-footer .btn-primary")!.click();
    await flushAsync();
    const firebase = await import("../firebase");
    const calls = vi.mocked(firebase.runTransaction).mock.calls as unknown as unknown[];
    const fnArg = (calls[calls.length - 1] as unknown[])[1] as (cur: unknown) => unknown;
    const payload = fnArg(null) as { rooms?: Record<string, { overrides?: Record<string, unknown> }> };
    expect(payload.rooms?.Phoenix?.overrides?.room_kick_member).toBe(true);
    overlay.remove();
  });

  it("profile เปลี่ยนจากคนอื่น (real-time) ตอน modal เปิดอยู่และไม่มี draft → รีเฟรชค่าใหม่", () => {
    const overlay = openModal();
    emit("admin/memberPermissions", { [MEMBER_ID]: { accessRole: "po", updatedAt: 9 } });
    const row = rowByAction(overlay, "Reveal ผลโหวต");
    expect(row.querySelector(".perm-effective")!.textContent).toContain("✓");
    overlay.remove();
  });

  it("ค้นหา action กรองแถวใน modal ได้", () => {
    const overlay = openModal();
    const search = overlay.querySelector<HTMLInputElement>(".perm-topbar input")!;
    search.value = "reveal";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = overlay.querySelectorAll(".perm-pane:not(.hidden) .perm-row");
    expect(rows.length).toBe(1); // "reveal" ตรงเฉพาะ voting_reveal (ชื่อ+key)
    expect(rows[0].querySelector(".perm-row-title")!.textContent).toBe("Reveal ผลโหวต");
    overlay.remove();
  });

  it("ปุ่มหมวด: กด ✗ ทั้งหมด → ทุก action ในหมวดเป็น deny + กลับด้วยตาม Role", () => {
    const overlay = openModal();
    // ⚠️ renderAll สร้าง DOM ใหม่ทั้ง list หลังทุกคลิก — ต้อง re-query ทุกครั้ง
    const findWheelCat = () =>
      Array.from(overlay.querySelectorAll<HTMLElement>(".perm-pane:not(.hidden) .perm-cat")).find((c) =>
        c.querySelector(".perm-cat-title")?.textContent?.includes("Wheel"),
      )!;
    expect(findWheelCat().querySelectorAll(".perm-row").length).toBe(5); // wheel มี 5 action
    findWheelCat()
      .querySelector<HTMLButtonElement>('.perm-tri--cat .perm-tri-btn[data-state="deny"]')!
      .click();
    for (const r of findWheelCat().querySelectorAll(".perm-row")) {
      expect(r.querySelector(".perm-tri-btn.active")?.getAttribute("data-state")).toBe("deny");
    }
    // ปุ่มหมวดตอนนี้ active = deny
    expect(findWheelCat().querySelector(".perm-tri--cat .perm-tri-btn.active")?.getAttribute("data-state")).toBe("deny");
    // กด "ตาม Role" ที่หมวด → กลับ inherit ทั้งหมด + ป้ายผสมหาย
    findWheelCat()
      .querySelector<HTMLButtonElement>('.perm-tri--cat .perm-tri-btn[data-state="inherit"]')!
      .click();
    for (const r of findWheelCat().querySelectorAll(".perm-row")) {
      expect(r.querySelector(".perm-tri-btn.active")?.getAttribute("data-state")).toBe("inherit");
    }
    expect(findWheelCat().querySelector(".perm-cat-mixed")).toBeNull();
    overlay.remove();
  });

  it("ปุ่มหมวด + ผสม: override รายแถวแล้ว header ขึ้น ≈ ผสม", () => {
    const overlay = openModal();
    setState(overlay, "หมุนกงล้อ", "deny"); // override เดี่ยวในหมวด Wheel
    const cat = Array.from(overlay.querySelectorAll<HTMLElement>(".perm-pane:not(.hidden) .perm-cat")).find(
      (c) => c.querySelector(".perm-cat-title")?.textContent?.includes("Wheel"),
    )!;
    expect(cat.querySelector(".perm-cat-mixed")?.textContent).toContain("ผสม");
    overlay.remove();
  });
});

describe("Role Templates pane", () => {
  const renderPane = (): HTMLElement => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    adminUi.renderRoleTemplatesPane(container);
    emit("admin/rolePermissions", null);
    return container;
  };

  it("render matrix ครบทุก action × 4 role", () => {
    const pane = renderPane();
    const rows = pane.querySelectorAll(".perm-matrix-row:not(.perm-matrix-head)");
    expect(rows.length).toBe(PERMISSION_REGISTRY.length);
    expect(pane.querySelectorAll(".perm-toggle").length).toBe(PERMISSION_REGISTRY.length * 4);
    pane.remove();
  });

  it("toggle cell → save → transaction บน admin/rolePermissions พร้อม _updatedAt guard", async () => {
    const pane = renderPane();
    const btn = pane.querySelector<HTMLButtonElement>(
      `.perm-toggle[aria-label="Reveal ผลโหวต / 👨‍💻 Dev = ปฏิเสธ"]`,
    );
    expect(btn).toBeTruthy();
    btn!.click(); // สลับเป็น allow
    const saveBtn = pane.querySelector<HTMLButtonElement>(".perm-templates-footer .btn-primary")!;
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    const firebase = await import("../firebase");
    const calls = vi.mocked(firebase.runTransaction).mock.calls as unknown as unknown[];
    expect(calls.length).toBe(1);
    const path = (calls[0] as unknown[])[0] as { path: string };
    expect(path.path).toBe("admin/rolePermissions");
    const fnArg = (calls[0] as unknown[])[1] as (cur: unknown) => unknown;
    const payload = fnArg(null) as Record<string, unknown>;
    expect((payload.dev as Record<string, unknown>).voting_reveal).toBe(true);
    expect(payload._updatedAt).toBeTruthy();
    pane.remove();
  });

  it("Restore Defaults → confirm → draft กลับค่า default (toggle แรกของ dev กลับ ✗)", async () => {
    const { showConfirmModal } = await import("../ui");
    const pane = renderPane();
    // แก้ template ใน DB ให้ dev reveal = true ก่อน
    emit("admin/rolePermissions", { dev: { voting_reveal: true } });
    const btn = pane.querySelector<HTMLButtonElement>(
      `.perm-toggle[aria-label="Reveal ผลโหวต / 👨‍💻 Dev = อนุญาต"]`,
    );
    expect(btn).toBeTruthy(); // effective ตาม DB
    pane.querySelector<HTMLButtonElement>(".btn-perm-reset")!.click();
    const opts = vi.mocked(showConfirmModal).mock.calls[vi.mocked(showConfirmModal).mock.calls.length - 1][0];
    opts.onConfirm?.();
    // กลับเป็น default: dev reveal = deny → label ปฏิเสธ
    const denyBtn = pane.querySelector<HTMLButtonElement>(
      `.perm-toggle[aria-label="Reveal ผลโหวต / 👨‍💻 Dev = ปฏิเสธ"]`,
    );
    expect(denyBtn).toBeTruthy();
    pane.remove();
  });

  it("ค้นหา action กรองแถวได้", () => {
    const pane = renderPane();
    const search = pane.querySelector<HTMLInputElement>(".member-toolbar input")!;
    search.value = "reveal";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = pane.querySelectorAll(".perm-matrix-row:not(.perm-matrix-head)");
    expect(rows.length).toBe(1); // "reveal" ตรงเฉพาะ voting_reveal (ชื่อ+key)
    const names = Array.from(rows).map((r) => r.querySelector(".perm-matrix-action")!.textContent);
    expect(names.some((n) => n?.includes("Reveal"))).toBe(true);
    pane.remove();
  });
});
