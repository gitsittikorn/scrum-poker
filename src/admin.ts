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
} from "./dom";
import { showToast, showConfirmModal, loadSuperAdminSettingsData } from "./ui";
import { AUTO_UNLOCK_SECONDS } from "./config";
import { restoreQaToolHome } from "./qaTool";
import { restoreCouponUatHome } from "./couponUat";
import { MEMBER_ROLES, ROOM_OPTIONS } from "./constants";
import { onMembersChanged, getAllMembers, addMember, updateMemberName, deleteMember } from "./members";
import {
  getCustomRooms,
  effectiveManagedRooms,
  getHiddenDefaultRooms,
  addCustomRoom,
  updateCustomRoom,
  deleteCustomRoom,
  hideDefaultRoom,
  restoreDefaultRoom,
  setRoomLock,
  isRoomLocked,
  saveRoomOrder,
  orderManagedRooms,
  onCustomRoomsChanged,
  onRoomLocksChanged,
  onRoomOrderChanged,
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
/** data-room ของเมนู sidebar ที่ active อยู่ (restore ตอน re-render หลัง custom rooms เปลี่ยน) */
let activeNav: string | null = null;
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
let unsubscribeRoomLocks: (() => void) | null = null;
let unsubscribeRoomOrder: (() => void) | null = null;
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
  // ⚙️ ตั้งค่าระบบย้ายมาอยู่ใน sidebar แล้ว — ซ่อนปุ่มเฟืองมุมขวาบน (เฉพาะห้อง admin)
  document.getElementById("btn-settings")?.classList.add("hidden");
  // โปรไฟล์บน sidebar — ชื่อของ super admin ที่ login อยู่
  const nameEl = document.getElementById("admin-username");
  if (nameEl) nameEl.textContent = state.currentUser?.name ?? "Super admin";
  bindKebabGlobalClose();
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
  // สถานะล็อคห้องเปลี่ยน → รีเฟรชตารางห้อง (chip 🔒)
  if (!unsubscribeRoomLocks) {
    unsubscribeRoomLocks = onRoomLocksChanged(() => {
      if (roomsTabActive) renderRoomManagerList();
    });
  }
  // ลำดับห้องเปลี่ยน (ลากวางจากเครื่องไหนก็ได้) → เรียงเมนู sidebar ใหม่
  if (!unsubscribeRoomOrder) {
    unsubscribeRoomOrder = onRoomOrderChanged(() => {
      renderRoomTabs();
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
  document.getElementById("btn-settings")?.classList.remove("hidden");
  document.getElementById("settings-manage-page")?.classList.add("hidden");
  superAdminPanel.classList.remove("qa-wide");
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  qaToolPage.classList.remove("qa-wide");
  couponUatPage.classList.add("hidden");
  couponUatPage.classList.remove("qa-wide");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  document.getElementById("settings-manage-page")?.classList.add("hidden");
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
  if (unsubscribeRoomLocks) {
    unsubscribeRoomLocks();
    unsubscribeRoomLocks = null;
  }
  if (unsubscribeRoomOrder) {
    unsubscribeRoomOrder();
    unsubscribeRoomOrder = null;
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

/** หัวข้อกลุ่มเมนูใน sidebar ("จัดการ" / "ฟีเจอร์ห้อง" / "เครื่องมือ") */
function navSection(label: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "admin-nav-section";
  el.textContent = label;
  return el;
}

/** รายการเมนู sidebar — คง class .super-admin-room-tab + data-room เดิมไว้ (E2E/selector เดิม) */
function navItem(roomCode: string, icon: string, label: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "super-admin-room-tab admin-nav-item";
  btn.dataset.room = roomCode;
  const ico = document.createElement("span");
  ico.className = "admin-nav-ico";
  ico.textContent = icon;
  const txt = document.createElement("span");
  txt.className = "admin-nav-label";
  txt.textContent = label;
  btn.append(ico, txt);
  btn.addEventListener("click", onClick);
  return btn;
}

// ── Drag & drop จัดลำดับห้องใน sidebar (บันทึกที่ settings/roomOrder) ─────

let dragRoomCode: string | null = null;

/** ทำให้รายการห้องใน sidebar ลากสลับลำดับได้ — วางเหนือ/ใต้ตามครึ่งของปุ่มเป้าหมาย */
function makeRoomNavItemDraggable(btn: HTMLButtonElement, code: string): void {
  btn.draggable = true;
  btn.addEventListener("dragstart", (e) => {
    dragRoomCode = code;
    btn.classList.add("dragging");
    if (e.dataTransfer) {
      e.dataTransfer.setData("text/plain", code);
      e.dataTransfer.effectAllowed = "move";
    }
  });
  btn.addEventListener("dragend", () => {
    dragRoomCode = null;
    btn.classList.remove("dragging");
    clearDropIndicators();
  });
  btn.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!dragRoomCode || dragRoomCode === code) return;
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const r = btn.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    btn.classList.toggle("drop-above", before);
    btn.classList.toggle("drop-below", !before);
  });
  btn.addEventListener("dragleave", () => {
    btn.classList.remove("drop-above", "drop-below");
  });
  btn.addEventListener("drop", (e) => {
    e.preventDefault();
    const before = btn.classList.contains("drop-above");
    btn.classList.remove("drop-above", "drop-below");
    const dragged = dragRoomCode;
    dragRoomCode = null;
    if (!dragged || dragged === code) return;
    // คำนวณลำดับใหม่จากรายการห้องปัจจุบันแล้วบันทึกทั้งชุด
    const codes = orderManagedRooms(allManagedRooms()).map((r) => r.code);
    const from = codes.indexOf(dragged);
    if (from >= 0) codes.splice(from, 1);
    const to = codes.indexOf(code);
    if (to < 0) codes.push(dragged);
    else codes.splice(before ? to : to + 1, 0, dragged);
    void saveRoomOrder(codes);
  });
}

function clearDropIndicators(): void {
  superAdminRoomTabs
    .querySelectorAll(".drop-above, .drop-below")
    .forEach((el) => el.classList.remove("drop-above", "drop-below"));
}

/** Render เมนู sidebar — แบ่ง section: จัดการ / ฟีเจอร์ห้อง (ห้องเดิม + custom) / เครื่องมือ */
function renderRoomTabs(): void {
  const active = activeNav;
  superAdminRoomTabs.innerHTML = "";
  superAdminRoomTabs.appendChild(navSection("จัดการ"));
  superAdminRoomTabs.appendChild(navItem(MEMBER_TAB, "👥", "สมาชิก", () => selectMemberTab()));
  superAdminRoomTabs.appendChild(navItem(ROOMS_TAB, "🏢", "ห้อง", () => selectRoomsTab()));
  superAdminRoomTabs.appendChild(navSection("ฟีเจอร์ห้อง"));
  for (const room of orderManagedRooms(allManagedRooms())) {
    // ไม่ใส่ไอคอนหน้าชื่อห้อง (แสดงแค่ชื่อห้อง — ico ว่างไว้ให้ label ต่อบรรทัดเดียวกัน)
    const btn = navItem(room.code, "", room.label, () => selectRoom(room.code));
    makeRoomNavItemDraggable(btn, room.code);
    superAdminRoomTabs.appendChild(btn);
  }
  superAdminRoomTabs.appendChild(navSection("เครื่องมือ"));
  superAdminRoomTabs.appendChild(navItem(QA_TOOL_TAB, "🧪", "Encrypt Tool", () => selectQaTool()));
  superAdminRoomTabs.appendChild(navItem(COUPON_UAT_TAB, "🎫", "Coupon UAT", () => selectCouponUat()));
  superAdminRoomTabs.appendChild(navSection("ตั้งค่า"));
  superAdminRoomTabs.appendChild(
    navItem("__settings__", "⚙️", "การตั้งค่าระบบ", () => selectSettingsManagePage()),
  );
  // rebuild แล้วคืน active ของเมนูเดิม (re-render เกิดได้ตอน custom rooms เปลี่ยน)
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    if (el.dataset.room === active) el.classList.add("active");
  });
}

/** ห้องทั้งหมดที่ super admin คุมได้ — เดิม (รวม override แก้ชื่อ/ซ่อน) + custom (real-time) */
function allManagedRooms(): { code: string; label: string }[] {
  return effectiveManagedRooms();
}

/** Show หน้า "การตั้งค่าระบบ" — ฟอร์มการ์ดโป๊กเกอร์/เวลาเคลียร์ข้อมูล/db report
 *  (ย้ายมาจาก settings modal — โหลดค่าจาก DB ทุกครั้งที่เปิดหน้า) */
function selectSettingsManagePage(): void {
  selectedRoom = null;
  activeNav = "__settings__";
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === "__settings__");
  });
  hideAllAdminPages();
  document.getElementById("settings-manage-page")?.classList.remove("hidden");
  document.getElementById("super-admin-settings")?.classList.remove("hidden");
  roomsTabActive = false;
  memberTabActive = false;
  superAdminPanel.classList.remove("qa-wide");
  void loadSuperAdminSettingsData();
}

// ── Kebab menu (ปุ่ม ⋮ รายแถว — สไตล์ back-office) ─────────────────────

interface KebabItem {
  className: string;
  label: string;
  title: string;
  danger?: boolean;
  onClick: () => void;
}

/** ปิด kebab ที่เปิดอยู่ทั้งหมด */
function closeAllKebabs(): void {
  document.querySelectorAll(".kebab-menu:not(.hidden)").forEach((m) => m.classList.add("hidden"));
  document.querySelectorAll(".kebab.open").forEach((b) => b.classList.remove("open"));
}

/** bind ครั้งเดียว — คลิกที่อื่น/กด Esc = ปิดเมนุ ⋮ ที่เปิดอยู่ */
let kebabGlobalBound = false;
function bindKebabGlobalClose(): void {
  if (kebabGlobalBound) return;
  kebabGlobalBound = true;
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof HTMLElement) || !e.target.closest(".kebab-wrap")) closeAllKebabs();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllKebabs();
  });
}

/** สร้างปุ่ม ⋮ + dropdown — item ใช้ class เดิม (เช่น member-row-btn perm)
 *  เพื่อให้ logic/E2E ที่อ้าง class นั้นยังทำงานหลังเปิดเมนูแล้ว */
function buildKebabMenu(items: KebabItem[]): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "kebab-wrap";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "member-row-btn kebab";
  btn.textContent = "⋮";
  btn.title = "การกระทำ";
  btn.setAttribute("aria-label", "เปิดเมนูการกระทำ");
  btn.setAttribute("aria-haspopup", "menu");
  const menu = document.createElement("div");
  menu.className = "kebab-menu hidden";
  for (const it of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `kebab-item ${it.className}${it.danger ? " danger" : ""}`;
    b.textContent = it.label;
    b.title = it.title;
    b.addEventListener("click", () => {
      closeAllKebabs();
      it.onClick();
    });
    menu.appendChild(b);
  }
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = menu.classList.contains("hidden");
    closeAllKebabs();
    menu.classList.toggle("hidden", !willOpen);
    btn.classList.toggle("open", willOpen);
    btn.setAttribute("aria-expanded", String(willOpen));
  });
  wrap.append(btn, menu);
  return wrap;
}

// ── Room Manager (เพิ่ม/ลบห้องแบบกำหนดเอง) ─────────────────────────────

let roomsTabActive = false;
let roomFormBound = false;

/** ซ่อนหน้าเนื้อหาทั้งหมดของ back-office (ทุก select* เรียกก่อนแล้วค่อยเปิดหน้าของตัวเอง —
 *  กันการ์ดหน้าเก่าตกค้างด้านล่างเมื่อสลับเมนู) */
function hideAllAdminPages(): void {
  superAdminPermissions.classList.add("hidden");
  qaToolPage.classList.add("hidden");
  qaToolPage.classList.remove("qa-wide");
  couponUatPage.classList.add("hidden");
  couponUatPage.classList.remove("qa-wide");
  memberManagePage.classList.add("hidden");
  document.getElementById("room-manage-page")?.classList.add("hidden");
  document.getElementById("settings-manage-page")?.classList.add("hidden");
  superAdminPanel.classList.remove("qa-wide"); // ตัวที่ต้องกว้างค่อยใส่กลับเองหลังเรียก helper
}

/** Show the Room Manager tab — เพิ่ม/ลบห้อง custom + ดูห้องทั้งหมด */
function selectRoomsTab(): void {
  selectedRoom = null;
  activeNav = ROOMS_TAB;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === ROOMS_TAB);
  });
  hideAllAdminPages();
  document.getElementById("room-manage-page")?.classList.remove("hidden");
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

/** รายการห้อง (ตาราง): ห้องเดิม (แก้ชื่อ/ซ่อนได้) + ห้อง custom — ทุกห้องล็อคได้ผ่าน ⋮ */
function renderRoomManagerList(): void {
  const body = document.getElementById("room-table-body");
  if (!body) return;
  body.textContent = "";

  const customs = getCustomRooms();
  for (const r of effectiveManagedRooms()) {
    const rm = r.custom ? (customs.find((c) => c.code === r.code)?.requireMember ?? false) : false;
    body.appendChild(buildRoomRow(r.code, r.label, r.custom, rm));
  }
  if (customs.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "admin-table-empty";
    td.textContent = "ยังไม่มีห้องที่เพิ่มเอง — เพิ่มได้จากฟอร์มด้านบน ใช้ได้ทันทีไม่ต้อง deploy";
    tr.appendChild(td);
    body.appendChild(tr);
  }

  // ห้องเดิมที่ถูกซ่อน — แสดงแถวกู้คืน (ไม่อยู่ในตารางหลัก)
  const hidden = getHiddenDefaultRooms();
  const hiddenWrap = document.getElementById("hidden-rooms-section");
  if (hiddenWrap) {
    hiddenWrap.classList.toggle("hidden", hidden.length === 0);
    const hiddenBody = document.getElementById("hidden-room-table-body");
    if (hiddenBody) {
      hiddenBody.textContent = "";
      for (const r of hidden) {
        const tr = document.createElement("tr");
        tr.className = "member-row room-manage-row";
        tr.dataset.code = r.code;
        const nameTd = document.createElement("td");
        nameTd.textContent = r.label;
        const codeTd = document.createElement("td");
        const codeEl = document.createElement("span");
        codeEl.className = "member-perm-chip";
        codeEl.textContent = r.code;
        codeTd.appendChild(codeEl);
        const typeTd = document.createElement("td");
        const chip = document.createElement("span");
        chip.className = "member-perm-chip lock";
        chip.textContent = "ซ่อนอยู่";
        typeTd.appendChild(chip);
        const actionsTd = document.createElement("td");
        actionsTd.className = "td-actions";
        actionsTd.appendChild(
          buildKebabMenu([
            {
              className: "member-row-btn restore",
              label: "♻️ กู้คืนห้อง",
              title: "แสดงห้องนี้กลับในระบบตามเดิม",
              onClick: () => {
                void restoreDefaultRoom(r.code);
              },
            },
          ]),
        );
        tr.append(nameTd, codeTd, typeTd, actionsTd);
        hiddenBody.appendChild(tr);
      }
    }
  }
}

function buildRoomRow(code: string, label: string, custom: boolean, requireMember = false): HTMLElement {
  const locked = isRoomLocked(code);
  const tr = document.createElement("tr");
  tr.className = "member-row room-manage-row";
  tr.dataset.code = code;
  if (locked) tr.dataset.locked = "1";

  // ชื่อห้อง — แก้ไข inline ได้ (เฉพาะห้อง custom) ผ่านเมนู ⋮ → แก้ไขชื่อห้อง
  const nameTd = document.createElement("td");
  const name = document.createElement("span");
  name.className = "member-row-name";
  name.textContent = label;
  nameTd.appendChild(name);
  if (locked) {
    const lockChip = document.createElement("span");
    lockChip.className = "member-perm-chip lock";
    lockChip.textContent = "🔒 ล็อค";
    lockChip.title = "ห้องถูกล็อก — ไม่มีใคร join ได้จนกว่าจะปลดล็อค";
    nameTd.appendChild(lockChip);
  }

  const startEditLabel = (): void => {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "member-row-input";
    input.value = label;
    input.maxLength = 30;
    name.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const save = () => {
      if (done) return;
      done = true;
      if (input.value.trim() && input.value.trim() !== label) {
        void updateCustomRoom(code, { label: input.value });
      } else {
        renderRoomManagerList();
      }
    };
    input.addEventListener("blur", save);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") {
        done = true;
        renderRoomManagerList();
      }
    });
  };

  const codeTd = document.createElement("td");
  const codeEl = document.createElement("span");
  codeEl.className = "member-perm-chip";
  codeEl.textContent = code;
  codeEl.title = `รหัสห้อง (URL: ?room=${code})`;
  codeTd.appendChild(codeEl);

  const typeTd = document.createElement("td");
  if (custom) {
    const chip = document.createElement("span");
    chip.className = "member-perm-chip overrides";
    chip.textContent = requireMember ? "custom · 👤 บังคับเลือกชื่อ" : "custom";
    chip.title = requireMember
      ? "ห้องที่เพิ่มเอง + บังคับเลือกชื่อสมาชิกตอน join (เหมือนห้อง poker squad) — ใช้ระบบสิทธิ์เต็มรูปแบบ"
      : "ห้องที่เพิ่มเอง — ใช้ฟอร์มเดิมแบบ TQM";
    typeTd.appendChild(chip);
  } else {
    const chip = document.createElement("span");
    chip.className = "member-perm-chip";
    chip.textContent = "default";
    chip.title = "ห้องเดิมของระบบ — แก้ชื่อ/ล็อค/ซ่อนได้ผ่านเมนู ⋮";
    typeTd.appendChild(chip);
  }

  // ⋮ การกระทำ: ล็อค + แก้ไขชื่อ (ทุกห้อง) · บังคับชื่อ (custom) · ลบ (ทุกห้อง —
  // ห้องเดิมเป็นการ "ซ่อน" แบบกู้คืนได้ + มี confirm, custom ลบทันทีตามเดิม)
  const actionsTd = document.createElement("td");
  actionsTd.className = "td-actions";
  const kebabItems: KebabItem[] = [
    {
      className: "member-row-btn lock",
      label: locked ? "🔓 ปลดล็อคห้อง" : "🔒 ล็อคห้อง",
      title: locked
        ? "เปิดให้ join ได้ตามปกติ"
        : "ล็อคห้อง — ไม่มีใคร join ได้ (รวม super admin) จนกว่าจะปลดล็อค",
      onClick: () => {
        void setRoomLock(code, !locked);
      },
    },
    {
      className: "member-row-btn edit",
      label: "✏️ แก้ไขชื่อห้อง",
      title: "แก้ไขชื่อแสดงของห้อง (รหัสห้องแก้ไม่ได้)",
      onClick: startEditLabel,
    },
  ];
  if (custom) {
    kebabItems.push({
      className: "member-row-btn require",
      label: requireMember ? "👤 ปิดบังคับเลือกชื่อ" : "👤 เปิดบังคับเลือกชื่อ",
      title: requireMember
        ? "เปลี่ยนเป็นฟอร์มเดิมแบบ TQM (พิมพ์ชื่อเอง ไม่ผูกสิทธิ์รายคน)"
        : "บังคับเลือกชื่อสมาชิกตอน join เหมือนห้อง poker squad — ใช้ระบบสิทธิ์เต็มรูปแบบ",
      onClick: () => {
        void updateCustomRoom(code, { requireMember: !requireMember });
      },
    });
  }
  kebabItems.push(
    custom
      ? {
          className: "member-row-btn delete",
          label: "🗑 ลบห้อง",
          title: "ลบห้องออกจากลิสต์",
          danger: true,
          onClick: () => {
            void deleteCustomRoom(code);
          },
        }
      : {
          className: "member-row-btn delete",
          label: "🗑 ลบห้อง (ซ่อน)",
          title: "ซ่อนห้องเดิมออกจากระบบ — กู้คืนได้จากหัวข้อ 'ห้องที่ซ่อน' ด้านล่าง",
          danger: true,
          onClick: () => {
            showConfirmModal({
              title: `ซ่อนห้อง "${label}"?`,
              message: `ห้องจะหายจาก dropdown หน้าแรก เมนู admin และระบบสิทธิ์\n(ข้อมูลในห้อง + สิทธิ์รายห้องยังอยู่ — กู้คืนได้จาก "ห้องที่ซ่อน")`,
              confirmText: "ซ่อนห้อง",
              danger: true,
              onConfirm: () => {
                void hideDefaultRoom(code);
              },
            });
          },
        },
  );
  actionsTd.appendChild(buildKebabMenu(kebabItems));

  tr.append(nameTd, codeTd, typeTd, actionsTd);
  return tr;
}

/** Show the Coupon UAT page — hides room permissions and detaches room listeners */
function selectCouponUat(): void {
  selectedRoom = null;
  activeNav = COUPON_UAT_TAB;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === COUPON_UAT_TAB);
  });
  hideAllAdminPages();
  couponUatPage.classList.remove("hidden");
  roomsTabActive = false;
  memberTabActive = false;
  // Widen panel + page for the coupon tables
  superAdminPanel.classList.add("qa-wide");
  couponUatPage.classList.add("qa-wide");
}

/** Show the QA Tool page — hides room permissions and detaches room listeners */
function selectQaTool(): void {
  selectedRoom = null;
  activeNav = QA_TOOL_TAB;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === QA_TOOL_TAB);
  });
  hideAllAdminPages();
  qaToolPage.classList.remove("hidden");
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
  activeNav = MEMBER_TAB;
  detachRoomListeners();
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === MEMBER_TAB);
  });
  hideAllAdminPages();
  memberManagePage.classList.remove("hidden");
  superAdminPanel.classList.remove("qa-wide");
  memberTabActive = true;
  roomsTabActive = false;
  renderMemberSubTabs();
  applyMemberSubTab();
  // member list — re-render ตอนรายชื่อเปลี่ยน (เฉพาะตอน sub-tab Members แสดง)
  if (!unsubscribeMembers) {
    unsubscribeMembers = onMembersChanged(() => {
      if (memberTabActive && memberSubTab === "members") renderMemberTable();
    });
  }
  // permission profiles — badge/filter ในคอลัมน์ + real-time sync
  if (!unsubscribeProfiles) {
    unsubscribeProfiles = subscribeAllMemberProfiles((s) => {
      memberProfiles = s.profiles;
      if (memberTabActive && memberSubTab === "members") renderMemberTable();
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
    renderMemberTable();
  } else if (memberSubTab === "templates") {
    if (templatesPane) renderRoleTemplatesPane(templatesPane);
  } else if (memberSubTab === "audit") {
    if (auditPane) renderAuditLogsPane(auditPane);
  }
}

/** bind search/filter/ฟอร์มเพิ่มสมาชิก ของ pane Members ครั้งเดียว (idempotent) */
let memberToolbarBound = false;
function bindMemberToolbar(): void {
  if (memberToolbarBound) return;
  const search = document.getElementById("member-search") as HTMLInputElement | null;
  const roleFilter = document.getElementById("member-role-filter") as HTMLSelectElement | null;
  const filter = document.getElementById("member-filter") as HTMLSelectElement | null;
  if (!search || !filter) return;
  search.addEventListener("input", () => renderMemberTable());
  filter.addEventListener("change", () => renderMemberTable());
  roleFilter?.addEventListener("change", () => renderMemberTable());
  // ฟอร์มเพิ่มสมาชิก (+ เพิ่มสมาชิก) — ชื่อ + เลือก role จาก dropdown
  const addName = document.getElementById("member-add-name") as HTMLInputElement | null;
  const addRole = document.getElementById("member-add-role") as HTMLSelectElement | null;
  const addBtn = document.getElementById("member-add-btn") as HTMLButtonElement | null;
  const doAdd = (): void => {
    if (!addName || !addRole) return;
    void addMember(addName.value, addRole.value as Member["role"]).then((ok) => {
      if (ok) addName.value = "";
      addName.focus();
    });
  };
  addBtn?.addEventListener("click", doAdd);
  addName?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") doAdd();
  });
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

/** Render ตารางสมาชิก — ตารางเดียว (เรียง a-z) + กรอง role/สิทธิ์ + ⋮ รายแถว
 *  (แทน layout คอลัมน์แยก role แบบเดิม — สไตล์ back-office) */
function renderMemberTable(): void {
  // กัน re-render ทำล้าง input ที่กำลังแก้ไขอยู่ (pattern เดียวกับ clickup.ts)
  if (document.activeElement?.classList.contains("member-row-input")) return;

  const body = document.getElementById("member-table-body");
  if (!body) return;
  const searchEl = document.getElementById("member-search") as HTMLInputElement | null;
  const roleFilterEl = document.getElementById("member-role-filter") as HTMLSelectElement | null;
  const filterEl = document.getElementById("member-filter") as HTMLSelectElement | null;
  const q = (searchEl?.value ?? "").trim().toLowerCase();
  const roleFilter = roleFilterEl?.value ?? "all";
  const filter = filterEl?.value ?? "all";

  /** ผ่านเงื่อนไขค้นหา + ตัวกรองสิทธิ์ */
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

  const entries = getAllMembers()
    .filter(([, m]) => roleFilter === "all" || m.role === roleFilter)
    .filter(([id, m]) => passes(m.name, id))
    // เรียงชื่อ a-z (localeCompare จัดการพ่วงวรรณยุกต์ไทยให้ด้วย)
    .sort(([, a], [, b]) => a.name.localeCompare(b.name, "th"));

  body.textContent = "";
  if (entries.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "admin-table-empty";
    td.textContent =
      q || filter !== "all" || roleFilter !== "all" ? "ไม่มีรายชื่อตรงเงื่อนไข" : "ยังไม่มีรายชื่อ";
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const [id, m] of entries) {
    body.appendChild(buildMemberRow(id, m.name, m));
  }
}

/** หนึ่งแถวสมาชิก (tr) — ชื่อ (inline edit ได้) | Role | สิทธิ์ chips | ⋮
 *  poker role (po/dev/qa/ux): แสดง badge access role พิเศษ + จำนวน override
 *  mk/team: กลุ่มห้อง Wheel — ไม่มี permission profile (แก้ชื่อ/ลบได้อย่างเดียว) */
function buildMemberRow(id: string, name: string, member: Member): HTMLElement {
  const role = member.role;
  const tr = document.createElement("tr");
  tr.className = "member-row";
  tr.dataset.id = id;

  // ชื่อ — swap เป็น input ตอนกด "แก้ชื่อ" จากเมนู ⋮
  const nameTd = document.createElement("td");
  const nameSpan = document.createElement("span");
  nameSpan.className = "member-row-name";
  nameSpan.textContent = name;
  nameTd.appendChild(nameSpan);

  const startEdit = (): void => {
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
      // ที่ update() ถูกเรียก — ถ้ายัง focus อยู่จะโดน guard กัน re-render ทำล้าง
      // input แล้วแถวชื่อเก่าค้างไปจนกว่าจะมี event อื่น — bug เดิมของหน้านี้)
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") {
        done = true;
        renderMemberTable();
      }
    });
  };

  // Role
  const roleTd = document.createElement("td");
  const roleChip = document.createElement("span");
  roleChip.className = "member-role-chip";
  roleChip.textContent = MEMBER_ROLES.find((r) => r.code === role)?.label ?? role;
  roleTd.appendChild(roleChip);

  // สิทธิ์ chips (เฉพาะ poker role)
  const permTd = document.createElement("td");
  const isPokerRole = role === "po" || role === "dev" || role === "qa" || role === "ux";
  if (isPokerRole) {
    const p = memberProfiles[id];
    if (p?.accessRole && p.accessRole !== "actual") {
      const chip = document.createElement("span");
      chip.className = "member-perm-chip";
      chip.textContent = `🛡 ${p.accessRole.toUpperCase()}`;
      chip.title = `Global Access Role = ${p.accessRole} (Actual Role ยังเป็น ${role})`;
      permTd.appendChild(chip);
    }
    const globalCount = Object.keys(p?.global ?? {}).length;
    const roomCount = Object.entries(p?.rooms ?? {}).reduce(
      (n, [, cfg]) =>
        n + Object.keys(cfg.overrides ?? {}).length + (cfg.accessRole && cfg.accessRole !== "actual" ? 1 : 0),
      0,
    );
    if (globalCount + roomCount > 0) {
      const chip = document.createElement("span");
      chip.className = "member-perm-chip overrides";
      chip.textContent = `⚙ ${globalCount + roomCount}`;
      chip.title = `Override รวม ${globalCount} · รายห้อง ${roomCount}`;
      permTd.appendChild(chip);
    }
    if (permTd.childElementCount === 0) {
      const def = document.createElement("span");
      def.className = "admin-table-muted";
      def.textContent = "default";
      permTd.appendChild(def);
    }
  } else {
    const muted = document.createElement("span");
    muted.className = "admin-table-muted";
    muted.textContent = "กลุ่ม Wheel";
    muted.title = "mk/team = bucket ห้อง Wheel — ไม่มี permission profile";
    permTd.appendChild(muted);
  }

  // ⋮ การกระทำ — จัดการสิทธิ์ (เฉพาะ poker role) / แก้ชื่อ / ลบ
  const actionsTd = document.createElement("td");
  actionsTd.className = "td-actions";
  const kebabItems: KebabItem[] = [];
  if (isPokerRole) {
    kebabItems.push({
      className: "member-row-btn perm",
      label: "🛡️ จัดการสิทธิ์",
      title: "จัดการสิทธิ์ (permission)",
      onClick: () => {
        openMemberPermissionModal(id, { name, role: member.role });
      },
    });
  }
  kebabItems.push(
    { className: "member-row-btn edit", label: "✏️ แก้ชื่อ", title: "แก้ไขชื่อ", onClick: startEdit },
    {
      className: "member-row-btn delete",
      label: "🗑 ลบ",
      title: "ลบสมาชิก (พร้อม permission profile)",
      danger: true,
      onClick: () => {
        void deleteMember(id).then(() => {
          // ลบสมาชิก → ยกเลิก permission profile ของคนนี้ด้วย (กัน id เดิมถูกใช้ต่อ)
          // ถ้ายังอยู่ในห้อง active session นั้นเสียสิทธิ์ที่ได้จาก profile ทันที (fail-safe)
          void deleteMemberProfile(id, name, {
            uid: state.currentUid ?? "unknown",
            name: state.currentUser?.name ?? "super admin",
          }).catch((err) => console.error("[MemberTab] delete profile failed:", err));
        });
      },
    },
  );
  actionsTd.appendChild(buildKebabMenu(kebabItems));

  tr.append(nameTd, roleTd, permTd, actionsTd);
  return tr;
}

/** Select a room and load its permissions */
function selectRoom(roomCode: string): void {
  selectedRoom = roomCode;
  activeNav = roomCode;
  // Update active tab
  superAdminRoomTabs.querySelectorAll(".super-admin-room-tab").forEach((btn) => {
    const el = btn as HTMLButtonElement;
    el.classList.toggle("active", el.dataset.room === roomCode);
  });
  // Show room name
  const room = effectiveManagedRooms().find((r) => r.code === roomCode);
  superAdminRoomName.textContent = room ? room.label : roomCode;
  hideAllAdminPages();
  superAdminPermissions.classList.remove("hidden");
  superAdminPanel.classList.remove("qa-wide");
  roomsTabActive = false;
  memberTabActive = false;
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
