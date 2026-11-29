/**
 * ============================================================
 * 🖥️ Permission Admin UI — Super Admin Panel > Member
 * ============================================================
 *  - Member Permission Modal (รายคน): access role + override ทุก action
 *    ทั้ง Global และ Per-Room + effective/source + save พร้อม concurrency
 *  - Role Templates Pane: matrix PO/Dev/QA/UX + save/restore defaults
 *  - Audit Logs Pane: ประวัติการเปลี่ยนสิทธิ์ (filter + load more)
 *
 * Draft-first: แก้ทุกอย่างใน draft — กด Save ถึงเขียน Firebase (กันเขียน
 * ถี่) · Cancel/ปิด modal มี unsaved confirm · conflict (คนอื่นแก้พร้อมกัน)
 * เก็บ draft ไว้ให้เลือกว่าจะโหลดค่าใหม่หรือแก้ต่อ
 *
 * XSS: ทุกค่าจาก DB/ผู้ใช้ ใส่ด้วย textContent/setAttribute เท่านั้น
 */
import { showToast, showConfirmModal } from "../ui";
import { getAllMembers } from "../members";
import { getCustomRooms, orderManagedRooms } from "../customRooms";
import { ROOM_OPTIONS } from "../constants";
import { state } from "../state";
import { db, get, query, ref, limitToLast } from "../firebase";
import { formatDateTime } from "../utils";
import type { Member } from "../types";
import {
  runDeputyMigration,
  completeDeputyCutover,
  rollbackDeputyCutover,
  getDeputyCutoverStatus,
  type DeputyMigrationReport,
} from "./migration";
import { PERMISSION_AUDIT_LOGS_PATH } from "./store";
import type {
  AccessRoleValue,
  MemberPermissionProfile,
  OverrideState,
  PermissionCategory,
  PermissionKey,
  PermissionResolution,
  PermissionSource,
  RoomPermissionConfig,
  RoleTemplates,
  TemplateRole,
} from "./types";
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  PERMISSION_REGISTRY,
  PERMISSION_ENTRIES,
  TEMPLATE_ROLES,
} from "./registry";
import { resolvePermission } from "./resolver";
import {
  PermissionConflictError,
  auditedDefaultTemplates,
  fetchMemberProfile,
  fetchRoleTemplatesUpdatedAt,
  getRoleTemplatesState,
  saveMemberProfile,
  saveRoleTemplates,
  subscribeAllMemberProfiles,
  subscribeRoleTemplates,
} from "./store";

/** สร้าง <option> เพิ่มเข้า select — ใช้แทน new Option (happy-dom ไม่มี global Option) */
function addOption(sel: HTMLSelectElement, label: string, value: string): void {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = label;
  sel.add(opt);
}

// ── shared labels ──

const ROLE_LABELS: Record<TemplateRole, string> = {
  po: "📋 PO",
  dev: "👨‍💻 Dev",
  qa: "🐛 QA",
  ux: "🎨 UX/UI",
};

const SOURCE_LABELS: Record<PermissionSource, string> = {
  room_override: "Override ห้อง",
  global_override: "Override รวม",
  room_access_role: "Access Role ห้อง",
  global_access_role: "Global Access Role",
  actual_role: "Role จริง",
  registry_default: "Default ระบบ",
};

/** key → feature flag ของห้องที่ผูกกัน (แสดง hint "ต้องผ่าน Feature ด้วย") */
const FEATURE_BOUND_KEYS: Partial<Record<PermissionKey, string>> = (() => {
  const m: Partial<Record<PermissionKey, string>> = {};
  const set = (keys: PermissionKey[], feature: string): void =>
    keys.forEach((k) => (m[k] = feature));
  set(
    ["voting_vote", "voting_custom_vote", "voting_reveal", "voting_reset", "voting_unlock"],
    "Poker",
  );
  set(
    [
      "clickup_fetch_task",
      "clickup_clear_task",
      "clickup_save_points",
      "clickup_regroom_task",
      "clickup_view_history",
      "clickup_clear_history",
      "grooming_change_mode",
      "grooming_no_need_task",
      "grooming_no_need_test",
      "grooming_no_need_dev",
      "grooming_no_need_ux",
      "grooming_hot_fix",
    ],
    "ClickUp",
  );
  set(["chat_read", "chat_send"], "Chat");
  set(["reaction_message", "reaction_live"], "React");
  set(["sound_send"], "Sound");
  set(
    ["wheel_spin", "wheel_shuffle", "wheel_add_entry", "wheel_reset", "wheel_clear"],
    "Wheel",
  );
  set(["speaker_clear_counts"], "Speaker Rotate");
  return m;
})();

// ── Member Permission Modal ─────────────────────────────────────────────

/** config รายห้องใน draft — accessRole เป็น null ได้ (จำแนกจาก undefined ใน
 *  payload: null = ผู้ใช้เลือก "สืบทอด" → ไม่เขียน key ลง DB เลย) */
interface DraftRoomConfig {
  accessRole: AccessRoleValue | null;
  overrides: Partial<Record<PermissionKey, boolean>>;
}

interface ModalDraft {
  accessRole: AccessRoleValue | null; // null = ไม่ตั้ง (ตาม actual role)
  global: Partial<Record<PermissionKey, boolean>>;
  rooms: Record<string, DraftRoomConfig>;
}

function draftFromProfile(profile: MemberPermissionProfile | null): ModalDraft {
  return {
    accessRole: profile?.accessRole && profile.accessRole !== "actual" ? profile.accessRole : null,
    global: { ...(profile?.global ?? {}) },
    rooms: Object.fromEntries(
      Object.entries(profile?.rooms ?? {}).map(([roomId, cfg]) => [
        roomId,
        { accessRole: cfg.accessRole ?? null, overrides: { ...(cfg.overrides ?? {}) } },
      ]),
    ),
  };
}

/** เทียบ draft กับ profile ต้นทาง — ใช้ตรวจ dirty (ปิด modal/confirm) */
function draftEqualsProfile(draft: ModalDraft, profile: MemberPermissionProfile | null): boolean {
  return JSON.stringify(toProfilePayload(draft)) === JSON.stringify(profile ?? {});
}

/** แปลง draft เป็น object ที่จะเขียนลง Firebase (ตัด key ว่างออก — sparse) */
function toProfilePayload(draft: ModalDraft): MemberPermissionProfile {
  const payload: MemberPermissionProfile = {};
  if (draft.accessRole) payload.accessRole = draft.accessRole;
  if (Object.keys(draft.global).length > 0) payload.global = { ...draft.global };
  const rooms: Record<string, RoomPermissionConfig> = {};
  for (const [roomId, cfg] of Object.entries(draft.rooms)) {
    const next: RoomPermissionConfig = {};
    if (cfg.accessRole) next.accessRole = cfg.accessRole;
    if (cfg.overrides && Object.keys(cfg.overrides).length > 0) next.overrides = { ...cfg.overrides };
    if (Object.keys(next).length > 0) rooms[roomId] = next;
  }
  if (Object.keys(rooms).length > 0) payload.rooms = rooms;
  return payload;
}

/** เปิด modal จัดการสิทธิ์ของสมาชิกคนเดียว (เรียกจาก admin.ts — ปุ่มโล่) */
export function openMemberPermissionModal(memberId: string, member: Member): void {
  document.getElementById("permission-modal")?.remove();

  let profile: MemberPermissionProfile | null = null;
  // template cache แบบ sync (listener singleton อาจยังไม่เคยฟัง — ได้ {} = default)
  let templates: RoleTemplates = getRoleTemplatesState().templates;
  let expectedUpdatedAt: number | null = null;
  let draft: ModalDraft = draftFromProfile(null);
  let scope: "global" | "room" = "global";
  let search = "";
  let expandAll = false; // แสดงราย action ย่อยของทุกกลุ่ม
  const catExpandOverride = new Set<PermissionCategory>(); // กลุ่มที่สถานะตรงข้าม expandAll
  let selectedRoom: string = ROOM_OPTIONS[0]?.code ?? "Kitsune";
  let saving = false;
  let dirty = false;
  const prevFocus = document.activeElement as HTMLElement | null;
  let unsubscribeProfiles: (() => void) | null = null;
  let unsubscribeTemplates: (() => void) | null = null;

  const closeModal = (): void => {
    document.removeEventListener("keydown", onKey);
    unsubscribeProfiles?.();
    unsubscribeTemplates?.();
    overlay.remove();
    prevFocus?.focus();
  };

  const confirmLoseDraft = (then: () => void): void => {
    if (!dirty) {
      then();
      return;
    }
    showConfirmModal({
      title: "ยังไม่ได้บันทึกการแก้ไข",
      message: "การแก้ไขสิทธิ์ที่ยังไม่กด Save จะถูกทิ้ง",
      confirmText: "ทิ้งการแก้ไข",
      danger: true,
      onConfirm: then,
    });
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    confirmLoseDraft(closeModal);
  };

  // ── DOM ──
  const overlay = document.createElement("div");
  overlay.id = "permission-modal";
  overlay.className = "modal-overlay active permission-modal-overlay";

  const content = document.createElement("div");
  content.className = "modal-content permission-modal-content";

  const header = document.createElement("div");
  header.className = "modal-header permission-modal-header";
  const h2 = document.createElement("h2");
  h2.textContent = "🛡️ จัดการสิทธิ์";
  const nameBadge = document.createElement("span");
  nameBadge.className = "perm-member-badge";
  nameBadge.textContent = `${member.name} · ${ROLE_LABELS[member.role as TemplateRole] ?? member.role}`;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-icon";
  closeBtn.title = "ปิด";
  closeBtn.setAttribute("aria-label", "ปิด");
  closeBtn.textContent = "✕";
  closeBtn.addEventListener("click", () => confirmLoseDraft(closeModal));
  header.append(h2, nameBadge, closeBtn);

  const metaRow = document.createElement("div");
  metaRow.className = "perm-meta-row";
  const actualLabel = document.createElement("span");
  actualLabel.className = "perm-meta-item";
  actualLabel.textContent = `Actual Role: ${ROLE_LABELS[member.role as TemplateRole] ?? member.role} (แก้ไม่ได้ — ใช้จัดกลุ่มโหวต/คะแนน/ClickUp)`;
  metaRow.appendChild(actualLabel);

  const scopeTabs = document.createElement("div");
  scopeTabs.className = "perm-scope-tabs";
  scopeTabs.setAttribute("role", "tablist");
  const globalTab = document.createElement("button");
  globalTab.type = "button";
  globalTab.className = "perm-scope-tab";
  globalTab.setAttribute("role", "tab");
  globalTab.textContent = "🌐 ทั่วไป (Global)";
  const roomTab = document.createElement("button");
  roomTab.type = "button";
  roomTab.className = "perm-scope-tab";
  roomTab.setAttribute("role", "tab");
  roomTab.textContent = "🏠 เฉพาะห้อง";
  scopeTabs.append(globalTab, roomTab);

  const globalPane = document.createElement("div");
  globalPane.className = "perm-pane";
  const roomPane = document.createElement("div");
  roomPane.className = "perm-pane hidden";

  // — ค้นหา action (ใช้กับ scope ที่กำลังดูอยู่) — แถวเดียวกับ scope tabs
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "super-admin-input perm-search-input";
  searchInput.placeholder = "🔍 ค้นหา action... (ชื่อ / key เช่น reveal, chat)";
  searchInput.autocomplete = "off";
  searchInput.setAttribute("aria-label", "ค้นหา action");
  searchInput.addEventListener("input", () => {
    search = searchInput.value.trim().toLowerCase();
    renderPermList(globalList, "global");
    renderPermList(roomList, "room");
  });

  // — ขยาย/ย่อราย action ย่อยของทุกกลุ่ม (default ย่อ = ตั้งเป็นกลุ่ม) —
  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "perm-expand-btn";
  expandBtn.title = "แสดง/ซ่อน action ย่อยในทุกกลุ่ม (กรณีต้องตั้งรายตัว)";
  const updateExpandBtn = (): void => {
    expandBtn.textContent = expandAll ? "▴ ย่อทั้งหมด" : "▾ รายละเอียด";
  };
  expandBtn.addEventListener("click", () => {
    expandAll = !expandAll;
    catExpandOverride.clear();
    updateExpandBtn();
    renderPermList(globalList, "global");
    renderPermList(roomList, "room");
  });
  updateExpandBtn();

  const topbar = document.createElement("div");
  topbar.className = "perm-topbar";
  topbar.append(scopeTabs, expandBtn, searchInput);

  // — global pane: access role + override list —
  const accessRow = document.createElement("div");
  accessRow.className = "perm-access-row";
  const accessLabel = document.createElement("label");
  accessLabel.textContent = "Global Access Role";
  accessLabel.className = "perm-access-label";
  const accessSelect = document.createElement("select");
  accessSelect.className = "super-admin-input perm-access-select";
  accessSelect.setAttribute("aria-label", "Global Access Role");
  addOption(accessSelect, "ตาม Actual Role (ค่าตั้งต้น)", "");
  for (const r of TEMPLATE_ROLES) addOption(accessSelect, ROLE_LABELS[r], r);
  accessSelect.addEventListener("change", () => {
    draft.accessRole = (accessSelect.value || null) as AccessRoleValue | null;
    markDirty();
    renderAll();
  });
  accessRow.append(accessLabel, accessSelect);
  globalPane.appendChild(accessRow);

  const globalList = buildPermListContainer();
  globalPane.appendChild(globalList);

  const resetGlobalBtn = document.createElement("button");
  resetGlobalBtn.type = "button";
  resetGlobalBtn.className = "btn btn-perm-reset";
  resetGlobalBtn.textContent = "↩️ ล้าง Override รวมทั้งหมด";
  resetGlobalBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "ล้าง Override รวมทั้งหมด?",
      message: "Access Role รวม + override ราย action ฝั่ง Global จะกลับเป็นค่าสืบทอด (ไม่แตะส่วนรายห้อง)",
      confirmText: "ล้าง",
      danger: true,
      onConfirm: () => {
        draft.accessRole = null;
        draft.global = {};
        markDirty();
        renderAll();
      },
    });
  });
  globalPane.appendChild(resetGlobalBtn);

  // — room pane: room selector + per-room config —
  const roomRow = document.createElement("div");
  roomRow.className = "perm-access-row";
  const roomLabel = document.createElement("label");
  roomLabel.textContent = "ห้อง";
  roomLabel.className = "perm-access-label";
  const roomSelect = document.createElement("select");
  roomSelect.className = "super-admin-input perm-access-select";
  roomSelect.setAttribute("aria-label", "เลือกห้อง");
  // ห้องเดิม + ห้อง custom ที่ super admin เพิ่มเอง (ตั้งสิทธิ์รายห้องได้เหมือนกันหมด)
  // เรียงตามลำดับที่ super admin ลากจัดไว้ใน sidebar (settings/roomOrder)
  const selectableRooms: { code: string; label: string }[] = orderManagedRooms([
    ...ROOM_OPTIONS,
    ...getCustomRooms().map((r) => ({ code: r.code, label: r.label })),
  ]);
  for (const r of selectableRooms) addOption(roomSelect, r.label, r.code);
  roomSelect.addEventListener("change", () => {
    selectedRoom = roomSelect.value;
    renderAll();
  });
  const roomAccessLabel = document.createElement("label");
  roomAccessLabel.textContent = "Access Role ของห้องนี้";
  roomAccessLabel.className = "perm-access-label";
  const roomAccessSelect = document.createElement("select");
  roomAccessSelect.className = "super-admin-input perm-access-select";
  roomAccessSelect.setAttribute("aria-label", "Access Role ของห้องนี้");
  addOption(roomAccessSelect, "สืบทอดจาก Global", "");
  addOption(roomAccessSelect, "ตาม Actual Role (ไม่สืบทอด Global)", "actual");
  for (const r of TEMPLATE_ROLES) addOption(roomAccessSelect, ROLE_LABELS[r], r);
  roomAccessSelect.addEventListener("change", () => {
    ensureRoomCfg().accessRole = (roomAccessSelect.value || null) as AccessRoleValue | null;
    // ค่า "" = สืบทอด → ถ้าห้องไม่เหลือค่าอะไรเลย ลบ config ทิ้ง (sparse)
    pruneRoomCfg();
    markDirty();
    renderAll();
  });
  roomRow.append(roomLabel, roomSelect, roomAccessLabel, roomAccessSelect);
  roomPane.appendChild(roomRow);

  const roomList = buildPermListContainer();
  roomPane.appendChild(roomList);

  const resetRoomBtn = document.createElement("button");
  resetRoomBtn.type = "button";
  resetRoomBtn.className = "btn btn-perm-reset";
  resetRoomBtn.textContent = "↩️ ล้าง Override ของห้องนี้";
  resetRoomBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "ล้าง Override ของห้องนี้?",
      message: `Access Role + override ราย action ของห้อง ${selectedRoom} จะกลับเป็นค่าสืบทอด`,
      confirmText: "ล้าง",
      danger: true,
      onConfirm: () => {
        delete draft.rooms[selectedRoom];
        markDirty();
        renderAll();
      },
    });
  });
  roomPane.appendChild(resetRoomBtn);

  // — footer: summary + save/cancel —
  const footer = document.createElement("div");
  footer.className = "perm-footer";
  const summary = document.createElement("span");
  summary.className = "perm-summary";
  summary.setAttribute("aria-live", "polite");
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-confirm-cancel";
  cancelBtn.textContent = "ยกเลิก";
  cancelBtn.addEventListener("click", () => confirmLoseDraft(closeModal));
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "💾 Save";
  saveBtn.addEventListener("click", () => void doSave());
  footer.append(summary, cancelBtn, saveBtn);

  content.append(header, metaRow, topbar, globalPane, roomPane, footer);
  overlay.appendChild(content);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) confirmLoseDraft(closeModal);
  });
  document.addEventListener("keydown", onKey);
  (document.getElementById("app") || document.body).appendChild(overlay);

  // ── real-time subscriptions — ลงทะเบียนหลัง DOM สร้างเสร็จ (subscribe emit
  //    ค่า cache แบบ sync ทันที — ถ้าเร็วกว่านี้จะชน TDZ ของ element ด้านบน)
  unsubscribeProfiles = subscribeAllMemberProfiles((s) => {
    // real-time: คนอื่นแก้ profile นี้พร้อมกัน → ถ้าเราไม่ dirty รีเฟรชให้เห็นค่าใหม่
    // (ถ้ากำลังแก้อยู่ = ไม่แตะ draft กันโดนเขียนทับงานที่กำลังแก้ค้าง)
    const latest = s.profiles[memberId] ?? null;
    const latestUpdated = latest?.updatedAt ?? null;
    if (!dirty && !saving && latestUpdated !== expectedUpdatedAt) {
      profile = latest;
      expectedUpdatedAt = latestUpdated;
      draft = draftFromProfile(latest);
      renderAll();
    }
  });
  unsubscribeTemplates = subscribeRoleTemplates((s) => {
    templates = s.templates;
    renderAll();
  });

  function ensureRoomCfg(): DraftRoomConfig {
    let cfg = draft.rooms[selectedRoom];
    if (!cfg) {
      cfg = { accessRole: null, overrides: {} };
      draft.rooms[selectedRoom] = cfg;
    }
    if (!cfg.overrides) cfg.overrides = {};
    return cfg;
  }
  function pruneRoomCfg(): void {
    const cfg = draft.rooms[selectedRoom];
    if (!cfg) return;
    const empty =
      !cfg.accessRole && (!cfg.overrides || Object.keys(cfg.overrides).length === 0);
    if (empty) delete draft.rooms[selectedRoom];
  }
  function markDirty(): void {
    dirty = true;
  }

  /** resolve จาก draft ปัจจุบัน (preview ผลลัพธ์สด ๆ ใน modal) */
  function previewResolve(key: PermissionKey, roomId: string | null): PermissionResolution {
    return resolvePermission({
      key,
      actualRole: member.role,
      roomId,
      profile: toProfilePayload(draft) as MemberPermissionProfile,
      templates,
    });
  }

  /** สร้าง list กลุ่มสิทธิ์ — default ย่อ: เห็นแค่หัวข้อกลุ่ม + ปุ่มชุดเดียวของกลุ่ม
   *  (ตาม Role / ✓ ทั้งกลุ่ม / ✗ ทั้งกลุ่ม) · ขยายดู action ย่อยผ่าน ▸ หรือปุ่ม
   *  "รายละเอียด" บน toolbar · ค้นหาแล้วกลุ่มที่เจอขยายอัตโนมัติ */
  function renderPermList(container: HTMLElement, scope: "global" | "room"): void {
    container.textContent = "";
    let shown = 0;
    const roomId = scope === "room" ? selectedRoom : null;
    const matches = (e: (typeof PERMISSION_REGISTRY)[number]): boolean =>
      !search ||
      e.name.toLowerCase().includes(search) ||
      e.key.toLowerCase().includes(search) ||
      e.description.toLowerCase().includes(search);

    for (const cat of CATEGORY_ORDER) {
      const entries = PERMISSION_REGISTRY.filter((e) => e.category === cat && matches(e));
      if (entries.length === 0) continue;
      const isExpanded = !!search || expandAll !== catExpandOverride.has(cat);
      // ห่อทั้งหมวดใน .perm-cat (grid 2 คอลัมน์บนจอกว้าง — header span เต็มแถว)
      const catWrap = document.createElement("div");
      catWrap.className = "perm-cat";
      const catHeader = document.createElement("div");
      catHeader.className = "perm-cat-header";

      // ▸/▾ ขยาย-ย่อกลุ่ม
      const catToggle = document.createElement("button");
      catToggle.type = "button";
      catToggle.className = "perm-cat-toggle";
      catToggle.textContent = isExpanded ? "▾" : "▸";
      catToggle.setAttribute("aria-expanded", String(isExpanded));
      catToggle.title = isExpanded
        ? "ย่อกลุ่ม"
        : `ขยายดู ${entries.length} action ในกลุ่ม (กรณีต้องตั้งรายตัว)`;
      catToggle.addEventListener("click", () => {
        if (catExpandOverride.has(cat)) catExpandOverride.delete(cat);
        else catExpandOverride.add(cat);
        renderPermList(globalList, "global");
        renderPermList(roomList, "room");
      });
      catHeader.appendChild(catToggle);

      const catTitle = document.createElement("span");
      catTitle.className = "perm-cat-title";
      catTitle.textContent = `${CATEGORY_LABELS[cat]} · ${entries.length}`;
      catTitle.title = `action ในกลุ่ม: ${entries.map((e) => e.name).join(" · ")}`;
      catHeader.appendChild(catTitle);

      // — ปุ่มควบคุมรวมของทั้งหมวด: ตั้งทุก action ในหมวดในคลิกเดียว —
      const entryStates = entries.map((e) => readOverrideState(scope, e.key));
      const allSame = entryStates.every((s) => s === entryStates[0]);
      const bulkCurrent: OverrideState | "mixed" = allSame ? entryStates[0] : "mixed";
      if (!allSame) {
        const mixed = document.createElement("span");
        mixed.className = "perm-cat-mixed";
        mixed.textContent = "≈ ผสม";
        mixed.title = "ในหมวดนี้มี override กับตาม Role ปนกัน — กดปุ่มเพื่อตั้งทั้งหมดให้เหมือนกัน";
        catHeader.appendChild(mixed);
      }
      const bulkTri = document.createElement("div");
      bulkTri.className = "perm-tri perm-tri--cat";
      bulkTri.setAttribute("role", "group");
      bulkTri.setAttribute("aria-label", `ตั้งทั้งหมวด ${CATEGORY_LABELS[cat]}`);
      const bulkStates: { v: OverrideState; label: string; title: string }[] = [
        { v: "inherit", label: "ตาม Role", title: "รีเซ็ตทั้งหมวดกลับตาม Role (ลบ override ทุกอันในหมวดนี้)" },
        { v: "allow", label: "✓ ทั้งหมด", title: "อนุญาตทุก action ในหมวดนี้ (override)" },
        { v: "deny", label: "✗ ทั้งหมด", title: "ปฏิเสธทุก action ในหมวดนี้ (override)" },
      ];
      for (const s of bulkStates) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `perm-tri-btn${bulkCurrent === s.v ? " active" : ""}`;
        btn.dataset.state = s.v;
        btn.textContent = s.label;
        btn.title = s.title;
        btn.setAttribute("aria-pressed", String(bulkCurrent === s.v));
        btn.addEventListener("click", () => {
          if (bulkCurrent === s.v) return; // ทั้งหมวดเป็นค่านี้อยู่แล้ว
          const roomCfg = scope === "room" ? ensureRoomCfg() : null;
          for (const entry of entries) {
            if (scope === "global") {
              if (s.v === "inherit") delete draft.global[entry.key];
              else draft.global[entry.key] = s.v === "allow";
            } else if (roomCfg) {
              if (s.v === "inherit") delete roomCfg.overrides![entry.key];
              else roomCfg.overrides![entry.key] = s.v === "allow";
            }
          }
          if (scope === "room") pruneRoomCfg();
          markDirty();
          renderAll();
        });
        bulkTri.appendChild(btn);
      }
      catHeader.appendChild(bulkTri);

      // — ป้ายสรุปสิทธิ์ที่ได้จริงของทั้งกลุ่ม (ยุบอยู่ก็เห็น) —
      const allowedCount = entries.filter((e) => previewResolve(e.key, roomId).allowed).length;
      const effChip = document.createElement("span");
      effChip.className = `perm-effective ${
        allowedCount === entries.length ? "allow" : allowedCount === 0 ? "deny" : "some"
      }`;
      effChip.textContent =
        allowedCount === entries.length
          ? "✓ ทั้งกลุ่ม"
          : allowedCount === 0
            ? "✗ ทั้งกลุ่ม"
            : `✓ ${allowedCount}/${entries.length}`;
      effChip.title = `สิทธิ์ที่ได้จริงตอนนี้ (รวมทุกชั้น): อนุญาต ${allowedCount} จาก ${entries.length} action`;
      catHeader.appendChild(effChip);
      catWrap.appendChild(catHeader);

      // ราย action ย่อย — แสดงเฉพาะตอนขยายกลุ่ม
      if (isExpanded) {
        for (const entry of entries) {
        shown++;
        const row = document.createElement("div");
        row.className = "perm-row";
        row.dataset.key = entry.key;

        const nameWrap = document.createElement("div");
        nameWrap.className = "perm-row-name";
        const nameEl = document.createElement("span");
        nameEl.className = "perm-row-title";
        nameEl.textContent = entry.name;
        nameWrap.appendChild(nameEl);
        // แสดงแค่ชื่อหลัก — คำอธิบาย/หมายเหตุย้ายไป tooltip (hover)
        const hints: string[] = [entry.key, entry.description];
        if (entry.actualRoleOnly) {
          hints.push("โหวตตาม Role จริงเสมอ — access role เปลี่ยนสิทธิ์นี้ไม่ได้");
        }
        const featHint = FEATURE_BOUND_KEYS[entry.key];
        if (featHint) hints.push(`ต้องผ่าน Feature "${featHint}" ของห้องด้วย`);
        nameWrap.title = hints.join(" · ");

        // tri-state segmented buttons — คลิกเดียว (สืบทอด / อนุญาต / ปฏิเสธ)
        const currentState = readOverrideState(scope, entry.key);
        const tri = document.createElement("div");
        tri.className = "perm-tri";
        tri.setAttribute("role", "group");
        tri.setAttribute("aria-label", `สถานะ ${entry.name}`);
        const states: { v: OverrideState; label: string; title: string }[] = [
          { v: "inherit", label: "ตาม Role", title: "ไม่ override — ตาม Access Role / Role Template ของคนนี้ (ป้ายขวาบอกว่าได้ ✓ หรือ ✗)" },
          { v: "allow", label: "✓ อนุญาต", title: "อนุญาตเสมอ — override เฉพาะคนนี้/ action นี้ ไม่สน Role" },
          { v: "deny", label: "✗ ปฏิเสธ", title: "ปฏิเสธเสมอ — override เฉพาะคนนี้/ action นี้ ไม่สน Role" },
        ];
        for (const s of states) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = `perm-tri-btn${currentState === s.v ? " active" : ""}`;
          btn.dataset.state = s.v;
          btn.textContent = s.label;
          btn.title = s.title;
          btn.setAttribute("aria-pressed", String(currentState === s.v));
          btn.addEventListener("click", () => {
            if (currentState === s.v) return; // กดปุ่มที่ active อยู่แล้ว = ไม่มีอะไรเปลี่ยน
            if (scope === "global") {
              if (s.v === "inherit") delete draft.global[entry.key];
              else draft.global[entry.key] = s.v === "allow";
            } else {
              const cfg = ensureRoomCfg();
              if (s.v === "inherit") delete cfg.overrides![entry.key];
              else cfg.overrides![entry.key] = s.v === "allow";
              pruneRoomCfg();
            }
            markDirty();
            renderAll();
          });
          tri.appendChild(btn);
        }

        // effective + source
        const res = previewResolve(entry.key, scope === "room" ? selectedRoom : null);
        const eff = document.createElement("span");
        eff.className = `perm-effective ${res.allowed ? "allow" : "deny"}`;
        eff.textContent = `${res.allowed ? "✓" : "✗"} ${SOURCE_LABELS[res.source]}`;
        eff.title = `Effective: ${res.allowed ? "อนุญาต" : "ปฏิเสธ"} — ที่มา: ${SOURCE_LABELS[res.source]}`;

          row.append(nameWrap, tri, eff);
          catWrap.appendChild(row);
        }
      }
      container.appendChild(catWrap);
    }

    if (search && shown === 0) {
      const empty = document.createElement("div");
      empty.className = "perm-empty";
      empty.textContent = `ไม่พบ action ที่ตรงกับ "${search}"`;
      container.appendChild(empty);
    }
  }

  function readOverrideState(scope: "global" | "room", key: PermissionKey): OverrideState {
    const v = scope === "global" ? draft.global[key] : draft.rooms[selectedRoom]?.overrides?.[key];
    if (v === true) return "allow";
    if (v === false) return "deny";
    return "inherit";
  }

  function buildPermListContainer(): HTMLElement {
    const list = document.createElement("div");
    list.className = "perm-list";
    return list;
  }

  function renderSummary(): void {
    const all = PERMISSION_REGISTRY.map((e) =>
      previewResolve(e.key, scope === "room" ? selectedRoom : null),
    );
    const allowed = all.filter((r) => r.allowed).length;
    const denied = all.length - allowed;
    const overrideCount =
      Object.keys(draft.global).length +
      Object.values(draft.rooms).reduce(
        (n, cfg) => n + Object.keys(cfg.overrides ?? {}).length,
        0,
      );
    summary.textContent = `อนุญาต ${allowed} · ปฏิเสธ ${denied} · Override ชัดเจน ${overrideCount}${
      dirty ? " · ● ยังไม่บันทึก" : ""
    }`;
  }

  function renderAll(): void {
    globalTab.classList.toggle("active", scope === "global");
    roomTab.classList.toggle("active", scope === "room");
    globalPane.classList.toggle("hidden", scope !== "global");
    roomPane.classList.toggle("hidden", scope !== "room");
    accessSelect.value = draft.accessRole ?? "";
    roomSelect.value = selectedRoom;
    roomAccessSelect.value = draft.rooms[selectedRoom]?.accessRole ?? "";
    renderPermList(globalList, "global");
    renderPermList(roomList, "room");
    renderSummary();
  }

  globalTab.addEventListener("click", () => {
    scope = "global";
    renderAll();
  });
  roomTab.addEventListener("click", () => {
    scope = "room";
    renderAll();
  });

  async function doSave(): Promise<void> {
    if (saving) return; // กัน double save
    if (!dirty) {
      showToast("ไม่มีการเปลี่ยนแปลงที่ต้องบันทึก");
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "…กำลังบันทึก";
    try {
      const actor = {
        uid: state.currentUid ?? "unknown",
        name: state.currentUser?.name ?? "super admin",
      };
      const result = await saveMemberProfile(
        memberId,
        member.name,
        toProfilePayload(draft),
        expectedUpdatedAt,
        actor,
      );
      expectedUpdatedAt = result.updatedAt;
      profile = toProfilePayload(draft);
      profileLoadGen++; // ทิ้งผลโหลดค้างในมือ (stale) กันมาทับ draft ที่บันทึกไปแล้ว
      dirty = false;
      showToast(`✅ บันทึกสิทธิ์ของ ${member.name} แล้ว (${result.changes.length} การเปลี่ยนแปลง)`);
      renderAll();
    } catch (err) {
      if (err instanceof PermissionConflictError) {
        // เก็บ draft ไว้ — ให้เลือกเองว่าจะโหลดค่าใหม่หรือแก้ต่อ (spec: keep draft on failure)
        showConfirmModal({
          title: "มีคนแก้สิทธิ์นี้พร้อมกัน",
          message:
            "อีก session บันทึกก่อนหน้านี้\nโหลดค่าล่าสุดจากฐานข้อมูลหรือไม่?\n(“ยกเลิก” = คง draft เดิมไว้ให้ตรวจและบันทึกใหม่)",
          confirmText: "โหลดค่าใหม่",
          onConfirm: async () => {
            await reloadProfile();
            showToast("โหลดค่าล่าสุดแล้ว — draft เดิมถูกแทนที่");
          },
        });
      } else {
        console.error("[PermModal] save failed:", err);
        showToast(`❌ บันทึกไม่สำเร็จ: ${(err as Error).message}`);
      }
    } finally {
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = "💾 Save";
    }
  }

  /** generation ของการโหลด profile — เพิ่มทุกครั้งที่เริ่มโหลดใหม่/บันทึกสำเร็จ:
   *  ผลโหลดเก่า (ช้ากว่า) ที่มาถึงทีหลังจะถูกทิ้ง ไม่เขียนทับ draft ที่ผู้ใช้
   *  เพิ่งแก้ไปแล้ว (กัน race: เปิด modal → แก้ไขเร็ว → initial load มาช้า) */
  let profileLoadGen = 0;

  async function reloadProfile(): Promise<void> {
    const gen = ++profileLoadGen;
    const s = await fetchMemberProfile(memberId);
    if (gen !== profileLoadGen || dirty) return; // มีอะไรใหม่กว่าแล้ว / ผู้ใช้แก้อยู่
    expectedUpdatedAt = s.updatedAt;
    profile = s.profile;
    draft = draftFromProfile(profile);
    dirty = false;
    renderAll();
  }

  // โหลดค่าแรก (get ตรง — updatedAt แม่นสำหรับ concurrency guard ตอน save)
  void (async () => {
    const gen = ++profileLoadGen;
    try {
      const s = await fetchMemberProfile(memberId);
      if (gen !== profileLoadGen || dirty) return; // ผู้ใช้แก้ไปก่อนแล้ว — อย่าทับ draft
      profile = s.profile;
      draft = draftFromProfile(profile);
      expectedUpdatedAt = s.updatedAt;
      renderAll();
    } catch (err) {
      console.error("[PermModal] initial load failed:", err);
      showToast("❌ โหลดสิทธิ์ไม่สำเร็จ — ลองปิดแล้วเปิดใหม่");
    }
  })();

  renderAll();
  accessSelect.focus();
}

// ── Role Templates Pane (matrix) ────────────────────────────────────────

/** แสดง/รีเฟรช pane Role Templates ใน super admin > Member (เรียกจาก admin.ts) */
export function renderRoleTemplatesPane(container: HTMLElement): void {
  container.textContent = "";

  let dbTemplates: RoleTemplates = {};
  let draft: RoleTemplates = {};
  let dirty = false;
  let saving = false;
  let expectedUpdatedAt: number | null = null;
  let search = "";

  const header = document.createElement("div");
  header.className = "perm-templates-header";
  const title = document.createElement("h3");
  title.textContent = "📋 Role Templates — สิทธิ์เริ่มต้นของแต่ละ Role";
  const sub = document.createElement("p");
  sub.className = "form-hint";
  sub.textContent =
    "แก้แล้วสมาชิกที่ไม่มี override ใช้ค่าใหม่ทันที (real-time) · Override รายคนไม่ถูกเขียนทับ";
  header.append(title, sub);

  const toolbar = document.createElement("div");
  toolbar.className = "member-toolbar";
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "super-admin-input";
  searchInput.placeholder = "ค้นหา action... (เช่น reveal, chat)";
  searchInput.autocomplete = "off";
  searchInput.addEventListener("input", () => {
    search = searchInput.value.trim().toLowerCase();
    renderMatrix();
  });
  toolbar.appendChild(searchInput);

  const matrixWrap = document.createElement("div");
  matrixWrap.className = "perm-matrix-wrap";
  const matrix = document.createElement("div");
  matrix.className = "perm-matrix";
  matrixWrap.appendChild(matrix);

  const footer = document.createElement("div");
  footer.className = "perm-footer perm-templates-footer";
  const counts = document.createElement("span");
  counts.className = "perm-summary";
  counts.setAttribute("aria-live", "polite");
  const restoreBtn = document.createElement("button");
  restoreBtn.type = "button";
  restoreBtn.className = "btn btn-perm-reset";
  restoreBtn.textContent = "↩️ คืนค่า Default";
  restoreBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "คืนค่า default ของระบบ?",
      message: "Template ทั้ง 4 role จะกลับเป็นค่า default ที่ถอดจากพฤติกรรมดั้งเดิม (สมาชิกที่ override เองไว้ไม่กระทบ)",
      confirmText: "คืนค่า default",
      danger: true,
      onConfirm: () => {
        draft = {}; // ไม่เก็บอะไร = ทุก role ใช้ audited default
        dirty = true;
        renderMatrix();
        renderCounts();
      },
    });
  });
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-confirm-cancel";
  cancelBtn.textContent = "ยกเลิก";
  cancelBtn.addEventListener("click", () => {
    if (!dirty) return;
    showConfirmModal({
      title: "ทิ้งการแก้ไข Template?",
      message: "การแก้ไขที่ยังไม่ Save จะถูกทิ้ง",
      confirmText: "ทิ้ง",
      danger: true,
      onConfirm: () => {
        draft = cloneSparse(dbTemplates);
        dirty = false;
        renderMatrix();
        renderCounts();
      },
    });
  });
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "💾 บันทึก Template";
  saveBtn.addEventListener("click", () => void doSave());
  footer.append(counts, restoreBtn, cancelBtn, saveBtn);

  container.append(header, toolbar, matrixWrap, footer);

  function effectiveValue(role: TemplateRole, key: PermissionKey): boolean {
    const v = draft[role]?.[key];
    if (typeof v === "boolean") return v;
    return PERMISSION_ENTRIES.get(key)!.default[role];
  }

  function toggleValue(role: TemplateRole, key: PermissionKey): void {
    const defaults = PERMISSION_ENTRIES.get(key)!.default;
    const current = effectiveValue(role, key);
    const next = !current;
    // เก็บ sparse: ค่าที่เท่ากับ default แล้ว = ลบออก (inherit default)
    if (!draft[role]) draft[role] = {};
    if (next === defaults[role]) delete draft[role]![key];
    else draft[role]![key] = next;
    if (Object.keys(draft[role]!).length === 0) delete draft[role];
    dirty = true;
    renderMatrix();
    renderCounts();
  }

  function cloneSparse(t: RoleTemplates): RoleTemplates {
    return Object.fromEntries(
      Object.entries(t).map(([role, map]) => [role, { ...map }]),
    ) as RoleTemplates;
  }

  function renderCounts(): void {
    const perRole = TEMPLATE_ROLES.map((role) => {
      const n = PERMISSION_REGISTRY.filter((e) => effectiveValue(role, e.key)).length;
      return `${ROLE_LABELS[role]} ${n}/${PERMISSION_REGISTRY.length}`;
    }).join(" · ");
    counts.textContent = `${perRole}${dirty ? " · ● ยังไม่บันทึก" : ""}`;
  }

  function renderMatrix(): void {
    matrix.textContent = "";
    // header row
    const head = document.createElement("div");
    head.className = "perm-matrix-row perm-matrix-head";
    const actionHead = document.createElement("div");
    actionHead.className = "perm-matrix-action";
    actionHead.textContent = "Action";
    head.appendChild(actionHead);
    for (const role of TEMPLATE_ROLES) {
      const cell = document.createElement("div");
      cell.className = "perm-matrix-cell";
      cell.textContent = ROLE_LABELS[role];
      head.appendChild(cell);
    }
    matrix.appendChild(head);

    const defaults = auditedDefaultTemplates();
    for (const cat of CATEGORY_ORDER) {
      const entries = PERMISSION_REGISTRY.filter(
        (e) =>
          e.category === cat &&
          (!search ||
            e.name.toLowerCase().includes(search) ||
            e.key.toLowerCase().includes(search)),
      );
      if (entries.length === 0) continue;
      const catRow = document.createElement("div");
      catRow.className = "perm-matrix-cat";
      catRow.textContent = CATEGORY_LABELS[cat];
      matrix.appendChild(catRow);

      for (const entry of entries) {
        const row = document.createElement("div");
        row.className = "perm-matrix-row";
        const action = document.createElement("div");
        action.className = "perm-matrix-action";
        action.textContent = entry.name;
        action.title = `${entry.key} — ${entry.description}`;
        if (entry.actualRoleOnly) {
          const badge = document.createElement("span");
          badge.className = "perm-roleonly-badge";
          badge.textContent = " โหวต";
          badge.title = "action นี้ใช้ Actual Role เป็นฐานเสมอ — access role ไม่เปลี่ยนสิทธิ์โหวต";
          action.appendChild(badge);
        }
        row.appendChild(action);
        for (const role of TEMPLATE_ROLES) {
          const cell = document.createElement("div");
          cell.className = "perm-matrix-cell";
          const btn = document.createElement("button");
          btn.type = "button";
          const val = effectiveValue(role, entry.key);
          const isDb = typeof dbTemplates[role]?.[entry.key] === "boolean";
          const isDefault = defaults[role]?.[entry.key] === val;
          btn.className = `perm-toggle ${val ? "allow" : "deny"}${
            isDb && !isDefault ? " custom" : ""
          }`;
          btn.textContent = val ? "✓" : "✗";
          btn.setAttribute("aria-label", `${entry.name} / ${ROLE_LABELS[role]} = ${val ? "อนุญาต" : "ปฏิเสธ"}`);
          btn.setAttribute("aria-pressed", String(val));
          btn.title = isDb && !isDefault ? "แก้จากค่า default แล้ว" : "ค่า default ของระบบ";
          btn.addEventListener("click", () => toggleValue(role, entry.key));
          cell.appendChild(btn);
          row.appendChild(cell);
        }
        matrix.appendChild(row);
      }
    }
  }

  async function doSave(): Promise<void> {
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "…กำลังบันทึก";
    try {
      const actor = {
        uid: state.currentUid ?? "unknown",
        name: state.currentUser?.name ?? "super admin",
      };
      const result = await saveRoleTemplates(draft, expectedUpdatedAt, actor);
      if (result.changedCount === 0) {
        showToast("ไม่มีการเปลี่ยนแปลงที่ต้องบันทึก");
      } else {
        showToast(`✅ บันทึก Role Template แล้ว (${result.changedCount} จุด)`);
      }
      expectedUpdatedAt = result.updatedAt;
      dbTemplates = cloneSparse(draft);
      dirty = false;
      renderMatrix();
      renderCounts();
    } catch (err) {
      if (err instanceof PermissionConflictError) {
        showConfirmModal({
          title: "มีคนแก้ Template พร้อมกัน",
          message: "โหลดค่าล่าสุดจากฐานข้อมูลหรือไม่? (ยกเลิก = คง draft ไว้)",
          confirmText: "โหลดค่าใหม่",
          onConfirm: () => {
            dbTemplates = cloneSparse(latestTemplates);
            draft = cloneSparse(dbTemplates);
            dirty = false;
            renderMatrix();
            renderCounts();
          },
        });
      } else {
        console.error("[PermTemplates] save failed:", err);
        showToast(`❌ บันทึกไม่สำเร็จ: ${(err as Error).message}`);
      }
    } finally {
      saving = false;
      saveBtn.disabled = false;
      saveBtn.textContent = "💾 บันทึก Template";
    }
  }

  // โหลดค่าจริงจาก listener (cache) + updatedAt แม่น
  let latestTemplates: RoleTemplates = {};
  subscribeRoleTemplates((s) => {
    latestTemplates = s.templates;
    if (!dirty && !saving) {
      dbTemplates = cloneSparse(s.templates);
      draft = cloneSparse(dbTemplates);
      renderMatrix();
      renderCounts();
    }
  });
  void fetchRoleTemplatesUpdatedAt()
    .then((t) => {
      expectedUpdatedAt = t;
    })
    .catch((err) => console.error("[PermTemplates] fetch updatedAt failed:", err));

  renderMatrix();
  renderCounts();
}

// ── Audit Logs Pane (เต็มรูปแบบ — ROUND 2) ─────────────────────────────

const AUDIT_ACTION_LABELS: Record<string, string> = {
  create_profile: "สร้าง profile",
  update_global_access_role: "แก้ Global Access Role",
  update_room_access_role: "แก้ Access Role รายห้อง",
  update_global_override: "แก้ Override รวม",
  update_room_override: "แก้ Override รายห้อง",
  reset_overrides: "ล้าง Override",
  update_role_template: "แก้ Role Template",
  restore_default_templates: "คืนค่า default template",
  delete_profile: "ลบ profile",
  legacy_deputy_migration: "Deputy Migration / Cutover",
};

/** แสดง pane Audit Logs — latest first + filter + load more (ไม่โหลดทั้งหมด) */
export function renderAuditLogsPane(container: HTMLElement): void {
  container.textContent = "";

  let limit = 50;
  let entries: { id: string; log: PermissionAuditLogLike }[] = [];
  let nameFilter = "";
  let actionFilter = "";
  let scopeFilter = "";

  const header = document.createElement("div");
  header.className = "perm-templates-header";
  const title = document.createElement("h3");
  title.textContent = "🧾 Audit Logs — ประวัติการเปลี่ยนสิทธิ์";
  const sub = document.createElement("p");
  sub.className = "form-hint";
  sub.textContent =
    "บันทึกทุกการเปลี่ยนสิทธิ์ (actor เป็น session reference ของระบบ anonymous auth — ไม่ใช่หลักฐานยืนยันตัวบุคคล)";
  header.append(title, sub);

  const toolbar = document.createElement("div");
  toolbar.className = "member-toolbar";
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "super-admin-input";
  nameInput.placeholder = "กรองชื่อสมาชิก...";
  nameInput.autocomplete = "off";
  nameInput.addEventListener("input", () => {
    nameFilter = nameInput.value.trim().toLowerCase();
    renderList();
  });
  const actionSel = document.createElement("select");
  actionSel.className = "super-admin-input";
  actionSel.setAttribute("aria-label", "กรองตาม action");
  addOption(actionSel, "ทุก action", "");
  for (const [k, label] of Object.entries(AUDIT_ACTION_LABELS)) {
    addOption(actionSel, label, k);
  }
  actionSel.addEventListener("change", () => {
    actionFilter = actionSel.value;
    renderList();
  });
  const scopeSel = document.createElement("select");
  scopeSel.className = "super-admin-input";
  scopeSel.setAttribute("aria-label", "กรองตาม scope");
  addOption(scopeSel, "ทุก scope", "");
  addOption(scopeSel, "Global", "global");
  addOption(scopeSel, "รายห้อง", "room");
  scopeSel.addEventListener("change", () => {
    scopeFilter = scopeSel.value;
    renderList();
  });
  toolbar.append(nameInput, actionSel, scopeSel);

  const listWrap = document.createElement("div");
  listWrap.className = "audit-log-wrap";
  const list = document.createElement("div");
  list.className = "audit-log-list";
  listWrap.appendChild(list);

  const footer = document.createElement("div");
  footer.className = "perm-footer";
  const count = document.createElement("span");
  count.className = "perm-summary";
  count.setAttribute("aria-live", "polite");
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "btn btn-primary";
  moreBtn.textContent = "⬇️ โหลดเพิ่ม (+50)";
  moreBtn.addEventListener("click", () => {
    limit += 50;
    void load();
  });
  footer.append(count, moreBtn);

  container.append(header, toolbar, listWrap, footer);

  async function load(): Promise<void> {
    list.textContent = "…กำลังโหลด";
    try {
      const snap = await getAuditPage(limit);
      const raw = (snap.val() as Record<string, PermissionAuditLogLike> | null) ?? {};
      entries = Object.entries(raw).map(([id, log]) => ({ id, log }));
      // push key เรียงตามเวลา ASC → กลับด้านเป็น latest first
      entries.reverse();
      renderList();
    } catch (err) {
      console.error("[AuditLogs] load failed:", err);
      list.textContent = "❌ โหลด Audit Logs ไม่สำเร็จ — ลองใหม่อีกครั้ง";
    }
  }

  function renderList(): void {
    list.textContent = "";
    const filtered = entries.filter(({ log }) => {
      if (nameFilter && !(log.targetMemberName ?? "").toLowerCase().includes(nameFilter) && !log.targetMemberId.toLowerCase().includes(nameFilter)) return false;
      if (actionFilter && log.action !== actionFilter) return false;
      if (scopeFilter && log.scope !== scopeFilter) return false;
      return true;
    });
    count.textContent = `แสดง ${filtered.length} จาก ${entries.length} รายการที่โหลด (ล่าสุดก่อน)`;
    if (filtered.length === 0) {
      const empty = document.createElement("p");
      empty.className = "form-hint";
      empty.textContent = entries.length === 0 ? "ยังไม่มีรายการ" : "ไม่มีรายการตรงเงื่อนไข";
      list.appendChild(empty);
      return;
    }
    for (const { log } of filtered) {
      const row = document.createElement("div");
      row.className = "audit-log-row";

      const time = document.createElement("span");
      time.className = "audit-log-time";
      time.textContent = log.timestamp ? formatDateTime(log.timestamp) : "—";
      time.title = `changeSet: ${log.changeSetId}`;

      const actor = document.createElement("span");
      actor.className = "audit-log-actor";
      actor.textContent = log.actorName || log.actorUid || "—";
      actor.title = `Actor (session): ${log.actorUid}`;

      const target = document.createElement("span");
      target.className = "audit-log-target";
      target.textContent =
        log.targetMemberId === "__role_template__"
          ? "Role Template"
          : log.targetMemberId === "__system__"
            ? "ระบบ (Cutover)"
            : log.targetMemberName || log.targetMemberId;

      const action = document.createElement("span");
      action.className = "audit-log-action";
      action.textContent = AUDIT_ACTION_LABELS[log.action] ?? log.action;
      if (log.scope === "room" && log.roomId) action.title = `ห้อง ${log.roomId}`;
      else action.title = "Global";

      const change = document.createElement("span");
      change.className = "audit-log-change";
      const fmt = (v: unknown): string =>
        v === null || v === undefined ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
      change.textContent = log.permissionKey
        ? `${log.permissionKey}: ${fmt(log.previousValue)} → ${fmt(log.newValue)}`
        : `${fmt(log.previousValue)} → ${fmt(log.newValue)}`;
      change.title = `${log.scope === "room" ? `ห้อง ${log.roomId ?? "—"} · ` : "Global · "}${log.permissionKey ?? ""}`;

      row.append(time, actor, target, action, change);
      list.appendChild(row);
    }
  }

  void load();
}

/** โครงสร้าง log ที่อ่านจาก DB (compatible กับ PermissionAuditLog แต่ id แยก) */
interface PermissionAuditLogLike {
  timestamp?: number;
  actorUid?: string;
  actorName?: string;
  targetMemberId: string;
  targetMemberName?: string;
  action: string;
  scope: string;
  roomId?: string | null;
  permissionKey?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  changeSetId?: string;
}

// โหลดหน้า log ล่าสุด (push key เรียงตามเวลา → limitToLast = รายการใหม่สุด N อัน)
function getAuditPage(limit: number): Promise<{ val: () => unknown }> {
  return get(query(ref(db, PERMISSION_AUDIT_LOGS_PATH), limitToLast(limit)));
}

// ── Deputy Migration Modal (ROUND 2 §11) ───────────────────────────────

/** เปิด modal ย้ายสิทธิ์ deputy เดิมเข้าระบบใหม่ — เรียกจากปุ่มใน tab Member */
export function openDeputyMigrationModal(): void {
  document.getElementById("deputy-migration-modal")?.remove();
  const prevFocus = document.activeElement as HTMLElement | null;

  const overlay = document.createElement("div");
  overlay.id = "deputy-migration-modal";
  overlay.className = "modal-overlay active";

  const content = document.createElement("div");
  content.className = "modal-content permission-modal-content";

  const header = document.createElement("div");
  header.className = "modal-header permission-modal-header";
  const h2 = document.createElement("h2");
  h2.textContent = "🔄 ย้ายสิทธิ์ Deputy เดิม";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-icon";
  closeBtn.setAttribute("aria-label", "ปิด");
  closeBtn.textContent = "✕";
  header.append(h2, closeBtn);

  const body = document.createElement("div");
  body.className = "deputy-migration-body";

  const info = document.createElement("p");
  info.className = "form-hint";
  info.textContent =
    "Deputy เดิม (constants.ts) จะได้ permission profile {Access Role: PO} ตามสิทธิ์ที่เคยได้ — หลัง migration สามารถ revoke/แก้ไขผ่านปุ่มโล่ได้ตามปกติ · Idempotent: รันซ้ำไม่เขียนทับ profile ที่มีอยู่แล้ว";
  body.appendChild(info);

  const statusRow = document.createElement("div");
  statusRow.className = "perm-meta-row";
  body.appendChild(statusRow);

  const reportBox = document.createElement("div");
  reportBox.className = "deputy-migration-report";
  body.appendChild(reportBox);

  const actions = document.createElement("div");
  actions.className = "perm-footer";
  const dryBtn = document.createElement("button");
  dryBtn.type = "button";
  dryBtn.className = "btn btn-primary";
  dryBtn.textContent = "🧪 Dry Run (ทดลอง — ไม่เขียนอะไร)";
  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "btn btn-primary";
  runBtn.textContent = "▶️ รัน Migration จริง";
  const cutoverBtn = document.createElement("button");
  cutoverBtn.type = "button";
  cutoverBtn.className = "btn btn-perm-reset";
  cutoverBtn.textContent = "🔒 ปิด Legacy ถาวร (Cutover)";
  const rollbackBtn = document.createElement("button");
  rollbackBtn.type = "button";
  rollbackBtn.className = "btn btn-perm-reset";
  rollbackBtn.textContent = "↩️ Rollback Cutover (emergency)";
  actions.append(dryBtn, runBtn, cutoverBtn, rollbackBtn);

  content.append(header, body, actions);
  overlay.appendChild(content);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeModal();
  });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") closeModal();
  };
  const closeModal = (): void => {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
    prevFocus?.focus();
  };
  closeBtn.addEventListener("click", closeModal);
  document.addEventListener("keydown", onKey);
  (document.getElementById("app") || document.body).appendChild(overlay);

  const actor = () => ({
    uid: state.currentUid ?? "unknown",
    name: state.currentUser?.name ?? "super admin",
  });

  async function refreshStatus(): Promise<void> {
    try {
      const st = await getDeputyCutoverStatus();
      statusRow.textContent = st.completed
        ? `สถานะ Legacy: 🔒 ปิดแล้วตั้งแต่ ${st.completedAt ? formatDateTime(st.completedAt) : "—"} (constants เฉย ๆ — ถอดได้ใน commit ถัดไป)`
        : "สถานะ Legacy: 🟢 ยังทำงาน (deputy ที่ยังไม่มี profile ใช้สิทธิ์ผ่าน constants)";
    } catch (err) {
      statusRow.textContent = "❌ อ่านสถานะ cutover ไม่สำเร็จ";
      console.error("[DeputyMigration] status failed:", err);
    }
  }

  function renderReport(report: DeputyMigrationReport): void {
    reportBox.textContent = "";
    const title = document.createElement("div");
    title.className = "deputy-migration-report-title";
    title.textContent = report.dryRun
        ? `ผล Dry Run (ตรวจสมาชิก ${report.totalMembersChecked} คน — จะสร้าง ${report.summary.wouldCreate} profile)`
        : `ผล Migration: สร้างใหม่ ${report.summary.created} · มีอยู่แล้ว ${report.summary.existing} · conflict ${report.summary.conflicts}`;
    reportBox.appendChild(title);
    for (const e of report.entries) {
      const row = document.createElement("div");
      row.className = "deputy-migration-row";
      const statusIcon =
        e.status === "created" ? "✅" : e.status === "would-create" ? "🧪" : e.status === "existing" ? "♻️" : "⚠️";
      row.textContent = `${statusIcon} ${e.deputyName}${e.memberId ? ` (id: ${e.memberId.slice(0, 8)}…)` : ""} — ${e.status}${e.note ? ` — ${e.note}` : ""}`;
      reportBox.appendChild(row);
    }
    if (report.uidOnlyDeputies.length > 0) {
      const warn = document.createElement("div");
      warn.className = "deputy-migration-row warn";
      warn.textContent = `⚠️ deputy แบบ uid-only (${report.uidOnlyDeputies.join(", ")}) จับคู่ member อัตโนมัติไม่ได้ — ถ้ายังต้องการสิทธิ์ ให้เปิดปุ่มโล่ของสมาชิกคนนั้นตั้งเอง`;
      reportBox.appendChild(warn);
    }
  }

  dryBtn.addEventListener("click", async () => {
    dryBtn.disabled = true;
    dryBtn.textContent = "…กำลังตรวจ";
    try {
      renderReport(await runDeputyMigration(true));
    } catch (err) {
      showToast(`❌ Dry run ไม่สำเร็จ: ${(err as Error).message}`);
    } finally {
      dryBtn.disabled = false;
      dryBtn.textContent = "🧪 Dry Run (ทดลอง — ไม่เขียนอะไร)";
    }
  });

  runBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "รัน Migration จริง?",
      message:
        "จะสร้าง permission profile {Access Role: PO} ให้ deputy ที่ยังไม่มี profile\n(รายการที่มีอยู่แล้ว/ชื่อซ้ำ/ไม่พบชื่อ จะไม่ถูกแตะ)",
      confirmText: "รัน Migration",
      onConfirm: async () => {
        try {
          const report = await runDeputyMigration(false);
          renderReport(report);
          showToast(`✅ Migration เสร็จ: สร้าง ${report.summary.created} · มีเดิม ${report.summary.existing} · conflict ${report.summary.conflicts}`);
        } catch (err) {
          showToast(`❌ Migration ไม่สำเร็จ: ${(err as Error).message}`);
        }
      },
    });
  });

  cutoverBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "ปิด Legacy Deputy ถาวร?",
      message:
        "หลังปิด: deputy ที่ไม่มี profile จะไม่ได้สิทธิ์จาก constants.ts อีก (สิทธิ์มาจากระบบใหม่ล้วน)\nตรวจผล Migration ให้แน่ใจก่อนกด — สามารถ Rollback ได้",
      confirmText: "ปิด Legacy",
      danger: true,
      onConfirm: () => {
        showConfirmModal({
          title: "ยืนยันอีกครั้ง — ปิด Legacy Deputy?",
          message: "การกระทำนี้บันทึกลง audit log และมีผลทั้งระบบตั้งแต่ session ถัดไป",
          confirmText: "ปิดเลย",
          danger: true,
          onConfirm: async () => {
            try {
              await completeDeputyCutover(actor());
              showToast("🔒 ปิด Legacy Deputy แล้ว — สิทธิ์ทั้งหมดมาจากระบบใหม่");
              void refreshStatus();
            } catch (err) {
              showToast(`❌ ไม่สำเร็จ: ${(err as Error).message}`);
            }
          },
        });
      },
    });
  });

  rollbackBtn.addEventListener("click", () => {
    showConfirmModal({
      title: "Rollback Cutover?",
      message: "legacy path (constants) จะกลับมาทำงานสำหรับ deputy ที่ยังไม่มี profile — ใช้ตอนฉุกเฉินเท่านั้น",
      confirmText: "Rollback",
      danger: true,
      onConfirm: async () => {
        try {
          await rollbackDeputyCutover(actor());
          showToast("↩️ Rollback แล้ว — legacy path กลับมาทำงาน");
          void refreshStatus();
        } catch (err) {
          showToast(`❌ ไม่สำเร็จ: ${(err as Error).message}`);
        }
      },
    });
  });

  void refreshStatus();
}

/** re-export ให้ admin.ts เรียกง่าย (ค้นชื่อสมาชิกจาก id) */
export function memberNameById(id: string): string {
  const found = getAllMembers().find(([mid]) => mid === id);
  return found ? found[1].name : id;
}
