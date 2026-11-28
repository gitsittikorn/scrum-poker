import { db, ref, get, update, onValue, off } from "./firebase";
import type { FeaturePermissions, Member } from "./types";
import type { MemberPermissionProfile } from "./permissions/types";
import {
  superAdminPanel,
  superAdminRoomTabs,
  superAdminPermissions,
  superAdminRoomName,
  superAdminToggles,
  qaToolPage,
  couponUatPage,
  memberManagePage,
  memberColumns,
} from "./dom";
import { showToast } from "./ui";
import { AUTO_UNLOCK_SECONDS } from "./config";
import { restoreQaToolHome } from "./qaTool";
import { restoreCouponUatHome } from "./couponUat";
import { MEMBER_ROLES, ROOM_OPTIONS } from "./constants";
import { onMembersChanged, getAllMembers, addMember, updateMemberName, deleteMember } from "./members";
import {
  getCustomRooms,
  addCustomRoom,
  deleteCustomRoom,
  onCustomRoomsChanged,
  type CustomRoom,
} from "./customRooms";
import { state } from "./state";
import { openMemberPermissionModal, renderRoleTemplatesPane, renderAuditLogsPane, openDeputyMigrationModal } from "./permissions/adminUi";
import { deleteMemberProfile, subscribeAllMemberProfiles } from "./permissions/store";

/** Rooms that super admin can manage (config กลางจาก constants.ts — ใช้ร่วมกับ permission UI) */
const MANAGED_ROOMS = ROOM_OPTIONS;

const FEATURE_KEYS: (keyof FeaturePermissions)[] = [
  "poker",
  "chat",
  "react",
  "sound",
  "wheel",
  "speakerRotate",
  "clickup",
];

const FEATURE_LABELS: Record<keyof FeaturePermissions, string> = {
  poker: "Poker",
  chat: "💬 Chat",
  react: "😀 React",
  sound: "🔊 Sound",
  wheel: "🎡 Wheel",
  speakerRotate: "🎤 Speaker Rotate",
  clickup: "🔗 ClickUp",
};

const FEATURE_ICONS: Record<keyof FeaturePermissions, string> = {
  poker: "",
  chat: "💬",
  react: "😀",
  sound: "🔊",
  wheel: "🎡",
  speakerRotate: "🎤",
  clickup: "🔗",
};

let selectedRoom: string | null = null;
/** Sentinel room code for the QA Tool tab (data conversion page, not a real room) */
const QA_TOOL_TAB = "__qa-tool__";
/** Sentinel room code for the Coupon UAT tab (คูปองส่วนลด TA, not a real room) */
const COUPON_UAT_TAB = "__coupon-uat__";
/** Sentinel room code for the Member tab (จัดการรายชื่อสมาชิกถาวร) */
const MEMBER_TAB = "__member__";
/** Sentinel room code for the Room Manager tab (จัดการห้องแบบกำหนดเอง) */
const ROOMS_TAB = "__rooms__";
/** true เมื่อ tab Member กำลังแสดงอยู่ — กัน re-render ตอนอยู่ tab อื่น */
let memberTabActive = false;
let unsubscribeMembers: (() => void) | null = null;
let unsubscribeProfiles: (() => void) | null = null;
let unsubscribeCustomRooms: (() => void) | null = null;
let permissionsListenerRef: ReturnType<typeof ref> | null = null;
let featuresListenerRef: ReturnType<typeof ref> | null = null;
let autoUnlockListenerRef: ReturnType<typeof ref> | null = null;
let renderScheduled = false;
/** sub-tab ปัจจุบันของ tab Member: รายชื่อ / template / audit log */
let memberSubTab: "members" | "templates" | "audit" = "members";
/** cache permission profile ทุกคน (สำหรับ badge/filter ในคอลัมน์สมาชิก) */
let memberProfiles: Record<string, MemberPermissionProfile> = {};

/** Current feature state and permissions for the selected room */
let currentFeatures: FeaturePermissions = { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };
let currentPermissions: FeaturePermissions = { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };
let currentAutoUnlock: number = AUTO_UNLOCK_SECONDS;
let currentAutoUnlockEditable: boolean = true;

/** Schedule a single render — batches feature + permission updates in same tick */
function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  queueMicrotask(() => {
    renderScheduled = false;
    renderPermissionToggles();
  });
}

/** Initialize the super admin panel — called when joining admin room */
export function initSuperAdminPanel(): void {
  superAdminPanel.classList.remove("hidden");
  renderRoomTabs();
  restoreQaToolHome(); // QA tool page back in its home spot (in case of standalone mode)
  restoreCouponUatHome(); // Coupon UAT page back in its home spot likewise
  // Custom rooms เปลี่ยน (เพิ่ม/ลบจากเครื่องไหนก็ได้) → tabs + list re-render แบบ real-time
  if (!unsubscribeCustomRooms) {
    unsubscribeCustomRooms = onCustomRoomsChanged(() => {
      renderRoomTabs();
      if (roomsTabActive) renderRoomManagerList();
    });
  }
  // Default to first room
  if (MANAGED_ROOMS.length > 0) {
    selectRoom(MANAGED_ROOMS[0].code);
  }
}

/** Destroy super admin panel — called when leaving admin room */
export function destroySuperAdminPanel(): void {
  superAdminPanel.classList.add("hidden");
  superAdminPanel.classList.remove("qa-wide");
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  qaToolPage.classList.remove("qa-wide");
  couponUatPage.classList.add("hidden");
  couponUatPage.classList.remove("qa-wide");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  superAdminRoomTabs.innerHTML = "";
  superAdminToggles.innerHTML = "";
  selectedRoom = null;
  memberTabActive = false;
  memberSubTab = "members";
  roomsTabActive = false;
  if (unsubscribeMembers) {
    unsubscribeMembers();
    unsubscribeMembers = null;
  }
  if (unsubscribeProfiles) {
    unsubscribeProfiles();
    unsubscribeProfiles = null;
  }
  if (unsubscribeCustomRooms) {
    unsubscribeCustomRooms();
    unsubscribeCustomRooms = null;
  }
  if (permissionsListenerRef) {
    off(permissionsListenerRef);
    permissionsListenerRef = null;
  }
  if (featuresListenerRef) {
    off(featuresListenerRef);
    featuresListenerRef = null;
  }
  if (autoUnlockListenerRef) {
    off(autoUnlockListenerRef);
    autoUnlockListenerRef = null;
  }
}

/** Render room tab buttons — ห้องเดิม + ห้อง custom (super admin เพิ่มเอง) */
function renderRoomTabs(): void {
  const active = selectedRoom;
  superAdminRoomTabs.innerHTML = "";
  for (const room of allManagedRooms()) {
    const btn = document.createElement("button");
    btn.className = "super-admin-room-tab";
    btn.textContent = room.label;
    btn.dataset.room = room.code;
    btn.addEventListener("click", () => selectRoom(room.code));
    superAdminRoomTabs.appendChild(btn);
  }
  // Room Manager tab — เพิ่ม/ลบห้องแบบกำหนดเอง
  const roomsBtn = document.createElement("button");
  roomsBtn.className = "super-admin-room-tab";
  roomsBtn.textContent = "🏢 ห้อง";
  roomsBtn.dataset.room = ROOMS_TAB;
  roomsBtn.addEventListener("click", () => selectRoomsTab());
  superAdminRoomTabs.appendChild(roomsBtn);
  // Member tab — รายชื่อสมาชิกถาวร (ClickUp + Wheel)
  const memberBtn = document.createElement("button");
  memberBtn.className = "super-admin-room-tab";
  memberBtn.textContent = "👥 Member";
  memberBtn.dataset.room = MEMBER_TAB;
  memberBtn.addEventListener("click", () => selectMemberTab());
  superAdminRoomTabs.appendChild(memberBtn);
  // QA Tool tab — data conversion page
  const qaBtn = document.createElement("button");
  qaBtn.className = "super-admin-room-tab";
  qaBtn.textContent = "🧪 Encrypt Order Tracking";
  qaBtn.dataset.room = QA_TOOL_TAB;
  qaBtn.addEventListener("click", () => selectQaTool());
  superAdminRoomTabs.appendChild(qaBtn);
  // Coupon UAT tab — คูปองส่วนลด TA
  const couponBtn = document.createElement("button");
  couponBtn.className = "super-admin-room-tab";
  couponBtn.textContent = "🎫 Coupon";
  couponBtn.dataset.room = COUPON_UAT_TAB;
  couponBtn.addEventListener("click", () => selectCouponUat());
  superAdminRoomTabs.appendChild(couponBtn);
  // rebuild แล้วคืน active ของ tab เดิม (re-render เกิดได้ตอน custom rooms เปลี่ยน)
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    if (el.dataset.room === active) el.classList.add("active");
  });
}

/** ห้องทั้งหมดที่ super admin คุมได้ — เดิม (ROOM_OPTIONS) + custom (real-time) */
function allManagedRooms(): { code: string; label: string }[] {
  return [
    ...MANAGED_ROOMS,
    ...getCustomRooms().map((r) => ({ code: r.code, label: r.label })),
  ];
}

// ── Room Manager (เพิ่ม/ลบห้องแบบกำหนดเอง) ─────────────────────────────

let roomsTabActive = false;
let roomFormBound = false;

/** Show the Room Manager tab — เพิ่ม/ลบห้อง custom + ดูห้องทั้งหมด */
function selectRoomsTab(): void {
  selectedRoom = null;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === ROOMS_TAB);
  });
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  couponUatPage.classList.add("hidden");
  memberManagePage.classList.add("hidden");
  const page = document.getElementById("room-manage-page");
  page?.classList.remove("hidden");
  memberTabActive = false;
  roomsTabActive = true;
  bindRoomForm();
  renderRoomManagerList();
}

/** ฟอร์มเพิ่มห้อง — bind ครั้งเดียว (input อยู่ใน index.html) */
function bindRoomForm(): void {
  if (roomFormBound) return;
  const codeInput = document.getElementById("room-code-input") as HTMLInputElement | null;
  const labelInput = document.getElementById("room-label-input") as HTMLInputElement | null;
  const requireBox = document.getElementById("room-require-member") as HTMLInputElement | null;
  const addBtn = document.getElementById("room-add-btn") as HTMLButtonElement | null;
  if (!codeInput || !labelInput || !requireBox || !addBtn) return;
  const doAdd = () => {
    void addCustomRoom(codeInput.value, labelInput.value, requireBox.checked).then((ok) => {
      if (ok) {
        codeInput.value = "";
        labelInput.value = "";
        codeInput.focus();
      }
    });
  };
  addBtn.addEventListener("click", doAdd);
  codeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") doAdd();
  });
  roomFormBound = true;
}

/** รายการห้อง: ห้องเดิม (ลบไม่ได้) + ห้อง custom (ลบได้) */
function renderRoomManagerList(): void {
  const list = document.getElementById("room-list");
  if (!list) return;
  list.textContent = "";

  const headDefault = document.createElement("div");
  headDefault.className = "member-col-header";
  headDefault.textContent = "ห้องเดิมของระบบ";
  list.appendChild(headDefault);
  for (const { code, label } of ROOM_OPTIONS) {
    list.appendChild(buildRoomRow(code, label, false));
  }

  const headCustom = document.createElement("div");
  headCustom.className = "member-col-header";
  headCustom.style.marginTop = "10px";
  headCustom.textContent = `ห้องที่เพิ่มเอง (${getCustomRooms().length})`;
  list.appendChild(headCustom);
  const customs = getCustomRooms();
  if (customs.length === 0) {
    const empty = document.createElement("small");
    empty.className = "form-hint";
    empty.textContent = "ยังไม่มี — เพิ่มได้จากฟอร์มด้านบน ใช้ได้ทันทีไม่ต้อง deploy";
    list.appendChild(empty);
  }
  for (const r of customs) {
    list.appendChild(buildRoomRow(r.code, r.label, true, r.requireMember));
  }
}

function buildRoomRow(code: string, label: string, custom: boolean, requireMember = false): HTMLElement {
  const row = document.createElement("div");
  row.className = "member-row room-manage-row";
  row.dataset.code = code;

  const nameWrap = document.createElement("span");
  nameWrap.className = "member-row-name-wrap";
  const name = document.createElement("span");
  name.className = "member-row-name";
  name.textContent = label;
  nameWrap.appendChild(name);
  const codeEl = document.createElement("span");
  codeEl.className = "member-perm-chip";
  codeEl.textContent = code;
  codeEl.title = `รหัสห้อง (URL: ?room=${code})`;
  nameWrap.appendChild(codeEl);
  if (requireMember) {
    const rm = document.createElement("span");
    rm.className = "member-perm-chip overrides";
    rm.textContent = "👤 บังคับเลือกชื่อ";
    rm.title = "ห้องนี้บังคับเลือกชื่อสมาชิกตอน join (เหมือนห้อง poker squad) — ใช้ระบบสิทธิ์เต็มรูปแบบ";
    nameWrap.appendChild(rm);
  }
  if (!custom) {
    const def = document.createElement("span");
    def.className = "member-perm-chip";
    def.textContent = "default";
    def.title = "ห้องเดิมของระบบ — ลบไม่ได้";
    nameWrap.appendChild(def);
  }

  const btns = document.createElement("span");
  btns.className = "member-row-btns";
  if (custom) {
    const delBtn = document.createElement("button");
    delBtn.className = "member-row-btn delete";
    delBtn.textContent = "✕";
    delBtn.title = "ลบห้องออกจากลิสต์";
    delBtn.addEventListener("click", () => {
      void deleteCustomRoom(code);
    });
    btns.appendChild(delBtn);
  }

  row.appendChild(nameWrap);
  row.appendChild(btns);
  return row;
}

/** Show the Coupon UAT page — hides room permissions and detaches room listeners */
function selectCouponUat(): void {
  selectedRoom = null;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === COUPON_UAT_TAB);
  });
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  couponUatPage.classList.remove("hidden");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  roomsTabActive = false;
  memberTabActive = false;
  // Widen panel + page for the coupon tables
  superAdminPanel.classList.add("qa-wide");
  couponUatPage.classList.add("qa-wide");
}

/** Show the QA Tool page — hides room permissions and detaches room listeners */
function selectQaTool(): void {
  selectedRoom = null;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === QA_TOOL_TAB);
  });
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.remove("hidden");
  couponUatPage.classList.add("hidden");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  roomsTabActive = false;
  memberTabActive = false;
  // Widen panel + tool page for the long tool rows
  superAdminPanel.classList.add("qa-wide");
  qaToolPage.classList.add("qa-wide");
}

/** Show the Member tab — sub-navigation: Members / Role Templates / Audit Logs
 *  (Members = 6 คอลัมน์ PO/Dev/QA/UX/UI/Monkey King/Team + จัดการสิทธิ์รายคน) */
function selectMemberTab(): void {
  selectedRoom = null;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === MEMBER_TAB);
  });
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  couponUatPage.classList.add("hidden");
  couponUatPage.classList.remove("qa-wide");
  memberManagePage.classList.remove("hidden");
  superAdminPanel.classList.remove("qa-wide");
  qaToolPage.classList.remove("qa-wide");
  memberTabActive = true;
  renderMemberSubTabs();
  applyMemberSubTab();
  // member list — re-render ตอนรายชื่อเปลี่ยน (เฉพาะตอน sub-tab Members แสดง)
  if (!unsubscribeMembers) {
    unsubscribeMembers = onMembersChanged(() => {
      if (memberTabActive && memberSubTab === "members") renderMemberColumns();
    });
  }
  // permission profiles — badge/filter ในคอลัมน์ + real-time sync
  if (!unsubscribeProfiles) {
    unsubscribeProfiles = subscribeAllMemberProfiles((s) => {
      memberProfiles = s.profiles;
      if (memberTabActive && memberSubTab === "members") renderMemberColumns();
    });
  }
}

/** Sub-navigation chips ใน tab Member: รายชื่อ / Role Templates / Audit Logs */
function renderMemberSubTabs(): void {
  const subTabs = document.getElementById("member-sub-tabs");
  if (!subTabs) return;
  subTabs.innerHTML = "";
  const tabs: { id: typeof memberSubTab; label: string }[] = [
    { id: "members", label: "👤 รายชื่อ + สิทธิ์" },
    { id: "templates", label: "📋 Role Templates" },
    { id: "audit", label: "🧾 Audit Logs" },
  ];
  for (const t of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "member-sub-tab";
    btn.textContent = t.label;
    btn.dataset.subtab = t.id;
    btn.classList.toggle("active", memberSubTab === t.id);
    btn.addEventListener("click", () => {
      memberSubTab = t.id;
      applyMemberSubTab();
    });
    subTabs.appendChild(btn);
  }
}

/** สลับ pane ตาม sub-tab ปัจจุบัน (+ สร้างเนื้อหา pane นั้นครั้งแรกที่เปิด) */
function applyMemberSubTab(): void {
  const membersPane = document.getElementById("member-pane-members");
  const templatesPane = document.getElementById("member-pane-templates");
  const auditPane = document.getElementById("member-pane-audit");
  renderMemberSubTabs();
  if (membersPane) membersPane.classList.toggle("hidden", memberSubTab !== "members");
  if (templatesPane) templatesPane.classList.toggle("hidden", memberSubTab !== "templates");
  if (auditPane) auditPane.classList.toggle("hidden", memberSubTab !== "audit");
  if (memberSubTab === "members") {
    bindMemberToolbar();
    renderMemberColumns();
  } else if (memberSubTab === "templates") {
    if (templatesPane) renderRoleTemplatesPane(templatesPane);
  } else if (memberSubTab === "audit") {
    if (auditPane) renderAuditLogsPane(auditPane);
  }
}

/** bind search/filter ของ pane Members ครั้งเดียว (idempotent) */
let memberToolbarBound = false;
function bindMemberToolbar(): void {
  if (memberToolbarBound) return;
  const search = document.getElementById("member-search") as HTMLInputElement | null;
  const filter = document.getElementById("member-filter") as HTMLSelectElement | null;
  if (!search || !filter) return;
  search.addEventListener("input", () => renderMemberColumns());
  filter.addEventListener("change", () => renderMemberColumns());
  // Deputy Migration — ย้ายสิทธิ์ deputy hardcode เข้าระบบใหม่ (dry-run + confirm)
  document.getElementById("btn-deputy-migration")?.addEventListener("click", () => {
    openDeputyMigrationModal();
  });
  memberToolbarBound = true;
}

/** Detach per-room feature/permission listeners (shared by QA + Member tabs) */
function detachRoomListeners(): void {
  if (permissionsListenerRef) {
    off(permissionsListenerRef);
    permissionsListenerRef = null;
  }
  if (featuresListenerRef) {
    off(featuresListenerRef);
    featuresListenerRef = null;
  }
  if (autoUnlockListenerRef) {
    off(autoUnlockListenerRef);
    autoUnlockListenerRef = null;
  }
}

/** Render 6 role columns with entries + inline edit/delete + add row
 *  + ปุ่มโล่ (จัดการสิทธิ์) + badge สำหรับ poker role (mk/team = กลุ่ม Wheel ไม่มีสิทธิ์) */
function renderMemberColumns(): void {
  // กัน re-render ทำล้าง input ที่กำลังแก้ไขอยู่ (pattern เดียวกับ clickup.ts)
  if (document.activeElement?.classList.contains("member-row-input")) return;

  const searchEl = document.getElementById("member-search") as HTMLInputElement | null;
  const filterEl = document.getElementById("member-filter") as HTMLSelectElement | null;
  const q = (searchEl?.value ?? "").trim().toLowerCase();
  const filter = filterEl?.value ?? "all";

  /** ผ่านเงื่อนไขค้นหา + ตัวกรองสิทธิ์ (ใช้กับทุกคอลัมน์เหมือนกัน) */
  const passes = (name: string, id: string): boolean => {
    if (q && !name.toLowerCase().includes(q)) return false;
    const p = memberProfiles[id];
    if (filter === "custom-access") return Boolean(p?.accessRole && p.accessRole !== "actual");
    if (filter === "has-overrides") {
      if (!p) return false;
      const g = Object.keys(p.global ?? {}).length;
      const r = Object.values(p.rooms ?? {}).reduce(
        (n, cfg) => n + Object.keys(cfg.overrides ?? {}).length + (cfg.accessRole ? 1 : 0),
        0,
      );
      return g + r > 0;
    }
    if (filter === "default") return !memberProfiles[id];
    return true; // all
  };

  const all = getAllMembers();
  memberColumns.innerHTML = "";

  for (const { code, label } of MEMBER_ROLES) {
    // เรียงชื่อ a-z ต่อคอลัมน์ (localeCompare จัดการพ่วงวรรณยุกต์ไทยให้ด้วย)
    const entries = all
      .filter(([, m]) => m.role === code)
      .filter(([id, m]) => passes(m.name, id))
      .sort(([, a], [, b]) => a.name.localeCompare(b.name, "th"));

    const col = document.createElement("div");
    col.className = `member-col member-col--${code}`;

    const header = document.createElement("div");
    header.className = "member-col-header";
    header.innerHTML = `${label} <span class="badge">${entries.length}</span>`;

    const rows = document.createElement("div");
    rows.className = "member-rows";
    if (entries.length === 0) {
      const empty = document.createElement("small");
      empty.className = "form-hint";
      empty.textContent = q || filter !== "all" ? "ไม่มีรายชื่อตรงเงื่อนไข" : "ยังไม่มีรายชื่อ";
      rows.appendChild(empty);
    }
    for (const [id, m] of entries) {
      rows.appendChild(buildMemberRow(id, m.name, m, code));
    }

    const addRow = document.createElement("div");
    addRow.className = "member-add-row";
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 50;
    input.autocomplete = "off";
    input.placeholder = "เพิ่มชื่อ...";
    const addBtn = document.createElement("button");
    addBtn.className = "btn btn-primary";
    addBtn.textContent = "+";
    addBtn.title = `เพิ่มชื่อใน ${label}`;
    const doAdd = () => {
      void addMember(input.value, code).then((ok) => {
        if (ok) input.value = "";
        input.focus();
      });
    };
    addBtn.addEventListener("click", doAdd);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") doAdd();
    });

    addRow.appendChild(input);
    addRow.appendChild(addBtn);

    col.appendChild(header);
    col.appendChild(rows);
    col.appendChild(addRow);
    memberColumns.appendChild(col);
  }
}

/** One member row — name span + ปุ่มโล่ (poker role) + inline edit (✏️) + delete (✕)
 *  poker role (po/dev/qa/ux): แสดง badge access role พิเศษ + จำนวน override
 *  mk/team: กลุ่มห้อง Wheel — ไม่มี permission profile (แก้ชื่อ/ลบได้อย่างเดียว) */
function buildMemberRow(id: string, name: string, member: Member, role: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "member-row";
  row.dataset.id = id;

  const nameWrap = document.createElement("span");
  nameWrap.className = "member-row-name-wrap";
  const nameSpan = document.createElement("span");
  nameSpan.className = "member-row-name";
  nameSpan.textContent = name;
  nameWrap.appendChild(nameSpan);

  const isPokerRole = role === "po" || role === "dev" || role === "qa" || role === "ux";
  if (isPokerRole) {
    const p = memberProfiles[id];
    if (p?.accessRole && p.accessRole !== "actual") {
      const chip = document.createElement("span");
      chip.className = "member-perm-chip";
      chip.textContent = `🛡 ${p.accessRole.toUpperCase()}`;
      chip.title = `Global Access Role = ${p.accessRole} (Actual Role ยังเป็น ${role})`;
      nameWrap.appendChild(chip);
    }
    const globalCount = Object.keys(p?.global ?? {}).length;
    const roomCount = Object.entries(p?.rooms ?? {}).reduce(
      (n, [rid, cfg]) =>
        n + Object.keys(cfg.overrides ?? {}).length + (cfg.accessRole && cfg.accessRole !== "actual" ? 1 : 0),
      0,
    );
    if (globalCount + roomCount > 0) {
      const chip = document.createElement("span");
      chip.className = "member-perm-chip overrides";
      chip.textContent = `⚙ ${globalCount + roomCount}`;
      chip.title = `Override รวม ${globalCount} · รายห้อง ${roomCount}`;
      nameWrap.appendChild(chip);
    }
  }

  const btns = document.createElement("span");
  btns.className = "member-row-btns";

  if (isPokerRole) {
    const permBtn = document.createElement("button");
    permBtn.className = "member-row-btn perm";
    permBtn.textContent = "🛡️";
    permBtn.title = "จัดการสิทธิ์ (permission)";
    permBtn.setAttribute("aria-label", `จัดการสิทธิ์ของ ${name}`);
    permBtn.addEventListener("click", () => {
      openMemberPermissionModal(id, { name, role: member.role });
    });
    btns.appendChild(permBtn);
  }

  const editBtn = document.createElement("button");
  editBtn.className = "member-row-btn edit";
  editBtn.textContent = "✏️";
  editBtn.title = "แก้ไข";
  editBtn.addEventListener("click", () => {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "member-row-input";
    input.value = name;
    input.maxLength = 50;
    nameSpan.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const save = () => {
      if (done) return;
      done = true;
      void updateMemberName(id, input.value);
    };
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (e) => {
      // Enter = ยืนยันผ่านการ blur — ให้ blur handler เป็นคน save เพื่อให้ focus
      // ออกจาก input "ก่อน" การเขียน DB เริ่ม (RTDB local echo ยิง listener ทันที
      // ที่ update() ถูกเรียก — ถ้ายัง focus อยู่จะโดน guard กัน re-render ทำล้าย
      // input แล้วแถวชื่อเก่าค้างไปจนกว่าจะมี event อื่น — bug เดิมของหน้านี้)
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") {
        done = true;
        renderMemberColumns();
      }
    });
  });

  const delBtn = document.createElement("button");
  delBtn.className = "member-row-btn delete";
  delBtn.textContent = "✕";
  delBtn.title = "ลบ";
  delBtn.addEventListener("click", () => {
    void deleteMember(id).then(() => {
      // ลบสมาชิก → ยกเลิก permission profile ของคนนี้ด้วย (กัน id เดิมถูกใช้ต่อ)
      // ถ้ายังอยู่ในห้อง active session นั้นเสียสิทธิ์ที่ได้จาก profile ทันที (fail-safe)
      void deleteMemberProfile(id, name, {
        uid: state.currentUid ?? "unknown",
        name: state.currentUser?.name ?? "super admin",
      }).catch((err) => console.error("[MemberTab] delete profile failed:", err));
    });
  });

  btns.appendChild(editBtn);
  btns.appendChild(delBtn);

  row.appendChild(nameWrap);
  row.appendChild(btns);
  return row;
}

/** Select a room and load its permissions */
function selectRoom(roomCode: string): void {
  selectedRoom = roomCode;
  // Update active tab
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === roomCode);
  });
  // Show room name
  const room = MANAGED_ROOMS.find((r) => r.code === roomCode);
  superAdminRoomName.textContent = room ? room.label : roomCode;
  superAdminPermissions.classList.remove("hidden");
  qaToolPage.classList.add("hidden");
  couponUatPage.classList.add("hidden");
  couponUatPage.classList.remove("qa-wide");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  roomsTabActive = false;
  memberTabActive = false;
  superAdminPanel.classList.remove("qa-wide");
  qaToolPage.classList.remove("qa-wide");
  // Listen for both feature state and permissions
  listenFeatureState(roomCode);
  listenPermissions(roomCode);
}

/** Listen to the room's feature flags + auto-unlock (shallow paths only, avoids downloading messages/users) */
function listenFeatureState(roomCode: string): void {
  if (featuresListenerRef) {
    off(featuresListenerRef);
    featuresListenerRef = null;
  }
  // Listen to features and autoUnlockSeconds separately to avoid downloading all messages/users
  const featuresRef = ref(db, `rooms/${roomCode}/features`);
  const autoUnlockRef = ref(db, `rooms/${roomCode}/autoUnlockSeconds`);

  onValue(featuresRef, (snap) => {
    currentFeatures = snap.exists()
      ? {
          poker: snap.val().poker ?? true,
          chat: snap.val().chat ?? true,
          react: snap.val().react ?? true,
          sound: snap.val().sound ?? true,
          wheel: snap.val().wheel ?? true,
          speakerRotate: snap.val().speakerRotate ?? true,
          clickup: snap.val().clickup ?? true,
        }
      : { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };
    scheduleRender();
  });

  onValue(autoUnlockRef, (snap) => {
    currentAutoUnlock = snap.exists() ? snap.val() : AUTO_UNLOCK_SECONDS;
    scheduleRender();
  });

  // Store refs for cleanup
  featuresListenerRef = featuresRef;
  autoUnlockListenerRef = autoUnlockRef;
}

/** Listen to feature permissions for a room (PO can edit) */
function listenPermissions(roomCode: string): void {
  if (permissionsListenerRef) {
    off(permissionsListenerRef);
    permissionsListenerRef = null;
  }
  permissionsListenerRef = ref(db, `admin/featurePermissions/${roomCode}`);
  onValue(permissionsListenerRef, (snap) => {
    currentPermissions = snap.exists()
      ? {
          poker: snap.val().poker ?? true,
          chat: snap.val().chat ?? true,
          react: snap.val().react ?? true,
          sound: snap.val().sound ?? true,
          wheel: snap.val().wheel ?? true,
          speakerRotate: snap.val().speakerRotate ?? true,
          clickup: snap.val().clickup ?? true,
        }
      : { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };
    currentAutoUnlockEditable = snap.exists()
      ? (snap.val().autoUnlockEditable ?? true)
      : true;
    scheduleRender();
  });
}

/** Render permission toggles for the selected room */
function renderPermissionToggles(): void {
  if (!selectedRoom) return;
  superAdminToggles.innerHTML = "";

  for (const key of FEATURE_KEYS) {
    const enabled = currentFeatures[key];
    const editable = currentPermissions[key];

    // Feature row container
    const row = document.createElement("div");
    row.className = "super-admin-feature-row";

    // Feature icon (large)
    const featureIcon = document.createElement("span");
    featureIcon.className = "super-admin-feature-icon";
    featureIcon.textContent = FEATURE_ICONS[key];

    // Feature label
    const featureLabel = document.createElement("span");
    featureLabel.className = "super-admin-feature-label";
    featureLabel.textContent = FEATURE_LABELS[key].slice(FEATURE_ICONS[key].length).trim();

    // Toggle 1: Feature ON/OFF (writes to rooms/{room}/features)
    const toggle1Label = document.createElement("label");
    toggle1Label.className = "toggle-label super-admin-toggle";

    const text1 = document.createElement("span");
    text1.className = "toggle-text";
    text1.textContent = "เปิดใช้";

    const checkbox1 = document.createElement("input");
    checkbox1.type = "checkbox";
    checkbox1.checked = enabled;
    checkbox1.setAttribute("aria-label", `Enable ${key}`);
    checkbox1.addEventListener("change", () => {
      handleFeatureStateChange(key, checkbox1.checked);
    });

    const switch1 = document.createElement("span");
    switch1.className = "toggle-switch";
    switch1.setAttribute("role", "switch");
    switch1.setAttribute("aria-checked", String(enabled));
    checkbox1.addEventListener("change", () => {
      switch1.setAttribute("aria-checked", String(checkbox1.checked));
    });

    toggle1Label.appendChild(text1);
    toggle1Label.appendChild(checkbox1);
    toggle1Label.appendChild(switch1);

    // Toggle 2: PO can edit (writes to admin/featurePermissions)
    const toggle2Label = document.createElement("label");
    toggle2Label.className = "toggle-label super-admin-toggle";

    const text2 = document.createElement("span");
    text2.className = "toggle-text";
    text2.textContent = "PO can edit";

    const checkbox2 = document.createElement("input");
    checkbox2.type = "checkbox";
    checkbox2.checked = editable;
    checkbox2.setAttribute("aria-label", `Allow PO to edit ${key}`);
    checkbox2.addEventListener("change", () => {
      handlePermissionChange(key, checkbox2.checked);
    });

    const switch2 = document.createElement("span");
    switch2.className = "toggle-switch";
    switch2.setAttribute("role", "switch");
    switch2.setAttribute("aria-checked", String(editable));
    checkbox2.addEventListener("change", () => {
      switch2.setAttribute("aria-checked", String(checkbox2.checked));
    });

    // Badge: show when PO cannot edit
    const badge = document.createElement("span");
    badge.className = "admin-only-badge" + (editable ? " hidden" : "");
    badge.textContent = "🔒 admin only";

    toggle2Label.appendChild(text2);
    toggle2Label.appendChild(checkbox2);
    toggle2Label.appendChild(switch2);
    toggle2Label.appendChild(badge);

    row.appendChild(featureIcon);
    row.appendChild(featureLabel);
    row.appendChild(toggle1Label);
    row.appendChild(toggle2Label);

    superAdminToggles.appendChild(row);
  }

  // ── Auto-unlock row ──
  const autoRow = document.createElement("div");
  autoRow.className = "super-admin-feature-row";

  const autoIcon = document.createElement("span");
  autoIcon.className = "super-admin-feature-icon";
  autoIcon.textContent = "⏱️";

  const autoLabel = document.createElement("span");
  autoLabel.className = "super-admin-feature-label";
  autoLabel.textContent = "Auto-unlock (วินาที)";

  // Auto-unlock value input
  const autoInput = document.createElement("input");
  autoInput.type = "number";
  autoInput.min = "5";
  autoInput.max = "300";
  autoInput.step = "5";
  autoInput.value = String(currentAutoUnlock);
  autoInput.className = "super-admin-input";
  autoInput.setAttribute("aria-label", "Auto-unlock seconds");
  autoInput.addEventListener("change", () => {
    handleAutoUnlockChange(parseInt(autoInput.value, 10));
  });

  // PO can edit auto-unlock toggle
  const autoToggleLabel = document.createElement("label");
  autoToggleLabel.className = "toggle-label super-admin-toggle";

  const autoText = document.createElement("span");
  autoText.className = "toggle-text";
  autoText.textContent = "PO can edit";

  const autoCheckbox = document.createElement("input");
  autoCheckbox.type = "checkbox";
  autoCheckbox.checked = currentAutoUnlockEditable;
  autoCheckbox.setAttribute("aria-label", "Allow PO to edit auto-unlock");
  autoCheckbox.addEventListener("change", () => {
    handleAutoUnlockPermissionChange(autoCheckbox.checked);
  });

  const autoSwitch = document.createElement("span");
  autoSwitch.className = "toggle-switch";
  autoSwitch.setAttribute("role", "switch");
  autoSwitch.setAttribute("aria-checked", String(currentAutoUnlockEditable));
  autoCheckbox.addEventListener("change", () => {
    autoSwitch.setAttribute("aria-checked", String(autoCheckbox.checked));
  });

  const autoBadge = document.createElement("span");
  autoBadge.className = "admin-only-badge" + (currentAutoUnlockEditable ? " hidden" : "");
  autoBadge.textContent = "🔒 admin only";

  autoToggleLabel.appendChild(autoText);
  autoToggleLabel.appendChild(autoCheckbox);
  autoToggleLabel.appendChild(autoSwitch);
  autoToggleLabel.appendChild(autoBadge);

  autoRow.appendChild(autoIcon);
  autoRow.appendChild(autoLabel);
  autoRow.appendChild(autoInput);
  autoRow.appendChild(autoToggleLabel);

  superAdminToggles.appendChild(autoRow);

  // Hint
  const hint = document.createElement("small");
  hint.className = "form-hint";
  hint.textContent = "เปลี่ยนแปลงจะบันทึกอัตโนมัติทันที — PO ในห้องจะเห็นผลทันที";
  superAdminToggles.appendChild(hint);
}

/** Save auto-unlock value change to Firebase */
async function handleAutoUnlockChange(seconds: number): Promise<void> {
  if (!selectedRoom) return;
  const val = Math.max(5, Math.min(300, isNaN(seconds) ? AUTO_UNLOCK_SECONDS : seconds));
  try {
    await update(ref(db, `rooms/${selectedRoom}`), { autoUnlockSeconds: val });
    showToast(`⏱️ Auto-unlock: ${val} วินาที`);
  } catch (err) {
    console.error("[SuperAdmin] Error saving auto-unlock:", err);
    showToast("❌ บันทึกไม่สำเร็จ");
  }
}

/** Save auto-unlock permission (PO can edit) to Firebase */
async function handleAutoUnlockPermissionChange(allowed: boolean): Promise<void> {
  if (!selectedRoom) return;
  try {
    await update(ref(db, `admin/featurePermissions/${selectedRoom}`), {
      autoUnlockEditable: allowed,
    });
    showToast(
      allowed
        ? `✅ PO สามารถแก้ไข Auto-unlock ได้`
        : `🔒 ล็อค Auto-unlock — admin only`
    );
  } catch (err) {
    console.error("[SuperAdmin] Error saving auto-unlock permission:", err);
    showToast("❌ บันทึกไม่สำเร็จ");
  }
}

/** Save feature state change to Firebase */
async function handleFeatureStateChange(
  feature: keyof FeaturePermissions,
  enabled: boolean
): Promise<void> {
  if (!selectedRoom) return;
  try {
    await update(ref(db, `rooms/${selectedRoom}/features`), {
      [feature]: enabled,
    });
    showToast(
      enabled
        ? `✅ เปิดใช้ ${FEATURE_LABELS[feature]}`
        : `❌ ปิด ${FEATURE_LABELS[feature]}`
    );
  } catch (err) {
    console.error("[SuperAdmin] Error saving feature state:", err);
    showToast("❌ บันทึกไม่สำเร็จ");
  }
}

/** Save permission change (PO can edit) to Firebase */
async function handlePermissionChange(
  feature: keyof FeaturePermissions,
  allowed: boolean
): Promise<void> {
  if (!selectedRoom) return;
  try {
    await update(ref(db, `admin/featurePermissions/${selectedRoom}`), {
      [feature]: allowed,
    });
    showToast(
      allowed
        ? `✅ PO สามารถแก้ไข ${FEATURE_LABELS[feature]} ได้`
        : `🔒 ล็อค ${FEATURE_LABELS[feature]} — admin only`
    );
  } catch (err) {
    console.error("[SuperAdmin] Error saving permissions:", err);
    showToast("❌ บันทึกไม่สำเร็จ");
  }
}

/**
 * Load feature permissions for a room (used by settings modal in ui.ts).
 * Returns true if PO is allowed to control the feature, false = admin only.
 * Absent = all allowed (backward compat).
 */
export async function loadFeaturePermissions(
  roomCode: string
): Promise<FeaturePermissions> {
  try {
    const snap = await get(ref(db, `admin/featurePermissions/${roomCode}`));
    if (snap.exists()) {
      const val = snap.val();
      return {
        poker: val.poker ?? true,
        chat: val.chat ?? true,
        react: val.react ?? true,
        sound: val.sound ?? true,
        wheel: val.wheel ?? true,
        speakerRotate: val.speakerRotate ?? true,
        clickup: val.clickup ?? true,
      };
    }
  } catch (err) {
    console.error("[SuperAdmin] Error loading permissions:", err);
  }
  return { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };
}
