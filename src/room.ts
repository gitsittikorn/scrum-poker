import { destroySuperAdminPanel, initSuperAdminPanel } from "./admin";
import { destroyChat, initChat, sendSystemMessage, syncChatInputState } from "./chat";
import { AUTO_UNLOCK_SECONDS, FEATURES } from "./config";
import { APP_VERSION, SUPER_ADMIN_NAME } from "./constants";
import { isRealNameRoom, isRoomLocked, isRoomHidden } from "./customRooms";
import { noNeedTaskCheckbox, realnameSelect, roleSelect, roomCodeDisplay, roomSelect, userBadge } from "./dom";
import {
  db,
  get,
  off,
  onDisconnect,
  onValue,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
} from "./firebase";
import { state } from "./state";
import type { FeatureFlags, FeaturePermissions, MemberRole, RoomData, User } from "./types";
import {
  applyFeatureFlags,
  closeSettings,
  saveUsername,
  showPage,
  showToast,
  updateSettingsFeatureState,
  updateSettingsPermissions,
} from "./ui";
import { escapeHtml } from "./utils";
import { getMemberById, getMemberIdByName } from "./members";
import { cancelUnlockTimer, resetPresenceTracking, updateUI } from "./voting";
import { clearAllWheelCache, destroyWheel, initWheelManual, resetWheelRoomOnLeave } from "./wheel";
import { destroyPermissionSession, initPermissionSession, onPermissionsChanged, can } from "./permissions/session";
import { resetClickUpAttention } from "./clickup";
import { rerenderFromLastRoomData } from "./voting";

let roomListenerRef: ReturnType<typeof ref> | null = null;
let forceRefreshRef: ReturnType<typeof ref> | null = null;
let permissionsListenerRef: ReturnType<typeof ref> | null = null;
/** ถอน subscription ของ onPermissionsChanged (ต่อ 1 join — กัน stacking) */
let unsubPermissions: (() => void) | null = null;

/** Track previous feature flags to detect changes */
let prevFeatures: FeatureFlags = {
  poker: true,
  chat: true,
  react: true,
  sound: true,
  wheel: true,
  speakerRotate: true,
  clickup: true,
};

export function checkUrlRoom(): void {
  const params = new URLSearchParams(window.location.search);
  const room = params.get("room");
  if (room) {
    const options = roomSelect.options;
    for (let i = 0; i < options.length; i++) {
      if (options[i].value === room) {
        roomSelect.value = room;
        break;
      }
    }
  }
}

/** กัน double-click ปุ่มเข้าร่วม — join เป็น async (หลาย await) กดซ้อนจะได้
 *  flow ซ้อนกันสองรอบ (ข้อความ "เข้าร่วมแล้ว" ซ้ำ + เขียน user record สองครั้ง) */
let joinInFlight = false;

export async function handleJoinRoom(): Promise<void> {
  if (joinInFlight) return;
  joinInFlight = true;
  try {
    await doJoinRoom();
  } finally {
    joinInFlight = false;
  }
}

async function doJoinRoom(): Promise<void> {
  const usernameInput = document.getElementById(
    "username-input",
  ) as HTMLInputElement;
  const username = usernameInput.value.trim();
  const roomCode = roomSelect.value;
  if (!username) {
    showToast("Please enter your name");
    usernameInput.focus();
    return;
  }
  if (username.length > 20) {
    showToast("ชื่อต้องไม่เกิน 20 ตัวอักษร");
    usernameInput.focus();
    return;
  }
  if (!roomCode) {
    showToast("Please select a room");
    roomSelect.focus();
    return;
  }
  if (!state.currentUid) {
    return;
  }

  // Block non-super-admin from joining admin room
  if (
    roomCode === "admin" &&
    (username !== SUPER_ADMIN_NAME || roleSelect.value !== "admin")
  ) {
    showToast("🛡️ ต้องใช้ชื่อและ Role admin เท่านั้น");
    return;
  }

  // 🔒 ห้องถูกล็อค (super admin ล็อคจาก back-office) — บล็อคการ join ทุกกรณี
  if (isRoomLocked(roomCode)) {
    showToast(`🔒 ห้องนี้ถูกล็อกชั่วคราว — ติดต่อ admin เพื่อปลดล็อค`);
    roomSelect.focus();
    return;
  }
  // 🚫 ห้องเดิมที่ถูกซ่อน (ลบ) จากระบบ — บล็อคการ join เหมือนกัน
  if (isRoomHidden(roomCode)) {
    showToast(`🚫 ห้องนี้ถูกลบออกจากระบบแล้ว`);
    roomSelect.focus();
    return;
  }
  // cache อาจยังไม่โหลด (listener race) — เช็คตรงจาก DB อีกชั้นกันพลาด
  try {
    const [lockSnap, cfgSnap] = await Promise.all([
      get(ref(db, `settings/roomLocks/${roomCode}`)),
      get(ref(db, `settings/customRooms/${roomCode}`)),
    ]);
    if (lockSnap.val() === true) {
      showToast(`🔒 ห้องนี้ถูกล็อกชั่วคราว — ติดต่อ admin เพื่อปลดล็อค`);
      roomSelect.focus();
      return;
    }
    if (cfgSnap.val()?.deleted === true) {
      showToast(`🚫 ห้องนี้ถูกลบออกจากระบบแล้ว`);
      roomSelect.focus();
      return;
    }
  } catch {
    /* อ่านไม่ได้ (rules/network) — ปล่อยผ่านตามค่าเดิม ไม่บล็อคคนใช้งานหลัก */
  }

  // ห้องบังคับเลือกชื่อจริง (poker เดิม + ห้อง custom ที่ super admin ติ๊ก requireMember)
  // บังคับเลือกชื่อจริงจาก member list ก่อนเข้า
  // (Wheel/TQM1/TQM2/admin/ห้อง custom แบบไม่บังคับ ใช้ฟอร์มเดิม — เลือกไว้ก็เก็บให้ แต่ไม่บังคับ)
  // ⚠️ dropdown เก็บ memberId (push key) — realName ถอดจาก member entry
  //    (id เป็นตัวตนถาวร: ลบแล้วเพิ่มชื่อเดิม = id ใหม่ ไม่สืบทอด permission)
  const selectedValue = realnameSelect.value.trim() || null;
  let memberId: string | null = null;
  if (selectedValue) {
    if (getMemberById(selectedValue)) {
      memberId = selectedValue; // value เป็น memberId จริง (ระบบใหม่)
    } else {
      // backward-compat: หน้าที่ค้างจาก version เก่ามี value เป็น "ชื่อ" — ถอด id ให้
      memberId = getMemberIdByName(selectedValue, roleSelect.value as MemberRole);
    }
  }
  const member = memberId ? getMemberById(memberId) : null;
  const realName: string | null = member?.name ?? null;

  if (isRealNameRoom(roomCode) && roleSelect.value !== "admin") {
    if (!realName) {
      showToast("เลือกชื่อที่แสดงใน comment ClickUp ก่อนเข้าห้องนี้");
      realnameSelect.focus();
      return;
    }
    // กันชื่อถูกลบ/เปลี่ยนระหว่างกรอกฟอร์ม (member list sync ใหม่ตอนกด join)
    if (!member) {
      showToast(`ชื่อ "${realnameSelect.selectedOptions[0]?.textContent ?? realName}" ไม่อยู่ในลิสต์ role นี้แล้ว — เลือกใหม่อีกครั้ง`);
      realnameSelect.focus();
      return;
    }
  }

  saveUsername(username);
  localStorage.setItem("scrum-poker-room", roomCode);
  localStorage.setItem("scrum-poker-realname", realName ?? "");
  localStorage.setItem("scrum-poker-memberid", memberId ?? "");
  state.currentUser = { uid: state.currentUid, name: username, realName, memberId };

  try {
    const roomRef = ref(db, `rooms/${roomCode}`);
    const snap = await get(roomRef);
    if (!snap.exists()) {
      await set(roomRef, {
        createdAt: serverTimestamp(),
        revealed: false,
        locked: false,
        autoUnlockSeconds: AUTO_UNLOCK_SECONDS,
      });
    }
    await joinRoom(roomCode, true);
    window.history.replaceState(null, "", `?room=${roomCode}`);
  } catch (err) {
    console.error("[Join] Error:", err);
    showToast("Failed to join room — check Firebase config");
  }
}

export async function joinRoom(
  roomCode: string,
  clearVote: boolean = true,
): Promise<void> {
  state.currentRoom = roomCode;
  state.currentRole = roleSelect.value;
  const selectedOption = roomSelect.options[roomSelect.selectedIndex];
  roomCodeDisplay.textContent = selectedOption ? selectedOption.text : roomCode;

  let existingVote: string | null = null;
  if (!clearVote) {
    const existingSnap = await get(
      ref(db, `rooms/${roomCode}/users/${state.currentUser!.uid}`),
    );
    if (existingSnap.exists()) {
      existingVote = existingSnap.val().vote ?? null;
    }
  }
  state.selectedCard = clearVote ? null : existingVote;

  // Clear any existing kicked flag (allows rejoin after being kicked)
  await remove(ref(db, `rooms/${roomCode}/kicked/${state.currentUser!.uid}`));

  const userRef = ref(db, `rooms/${roomCode}/users/${state.currentUser!.uid}`);
  await set(userRef, {
    name: state.currentUser!.name,
    // ชื่อจริงจาก member list — ClickUp + ห้อง Wheel ใช้, ห้อง poker แสดงชื่อเล่น (name)
    realName: state.currentUser!.realName ?? null,
    // push key ของ member ที่เลือก — permission profile อ้างอิงตัวนี้ (null = ไม่ได้เลือก)
    memberId: state.currentUser!.memberId ?? null,
    role: roleSelect.value,
    vote: clearVote ? null : existingVote,
    online: true,
    lastSeen: serverTimestamp(),
  });

  const presenceRef = ref(
    db,
    `rooms/${roomCode}/users/${state.currentUser!.uid}/online`,
  );
  await onDisconnect(presenceRef).set(false);

  const typingPresenceRef = ref(
    db,
    `rooms/${roomCode}/typing/${state.currentUser!.uid}`,
  );
  onDisconnect(typingPresenceRef).remove();

  const role = roleSelect.value;
  const roleIcon =
    role === "dev"
      ? "👨‍💻"
      : role === "qa"
        ? "🐛"
        : role === "ux"
          ? "🎨"
          : role === "admin"
            ? "🛡️"
            : "📋";
  const roleName =
    role === "dev"
      ? "Dev"
      : role === "qa"
        ? "QA"
        : role === "ux"
          ? "UX/UI"
          : role === "admin"
            ? "Admin"
            : "PO";
  userBadge.className = `user-badge ${role === "admin" ? "admin" : role}`;
  userBadge.innerHTML = `${roleIcon} ${escapeHtml(state.currentUser!.name)} <span class="user-role">(${roleName})</span>`;

  // Reset prevFeatures before listening
  prevFeatures = {
    poker: true,
    chat: true,
    react: true,
    sound: true,
    wheel: true,
    speakerRotate: true,
    clickup: true,
  };

  showPage("room");
  applyFeatureFlags(); // Apply role-based visibility (e.g. delete button for PO)

  // Super admin: only if name + role + room all match
  state.isSuperAdmin =
    roomCode === "admin" &&
    state.currentUser?.name === SUPER_ADMIN_NAME &&
    state.currentRole === "admin";
  if (state.isSuperAdmin) {
    initSuperAdminPanel();
    // Hide poker UI — admin room only shows super admin panel
    const votingStatus = document.querySelector(".voting-status");
    const votingSection = document.querySelector(".voting-section");
    const adminControls = document.querySelector(".admin-controls");
    const participantsSection = document.querySelector(".participants-section");
    votingStatus?.classList.add("hidden");
    votingSection?.classList.add("hidden");
    adminControls?.classList.add("hidden");
    participantsSection?.classList.add("hidden");
    // Bottom bar: hide center buttons, hide delete room, show only leave on the right
    const bottomBar = document.getElementById("bottom-bar");
    const bottomBarCenter = document.querySelector(".bottom-bar-center");
    const deleteWrapper = document.getElementById("delete-room-wrapper");
    bottomBar?.classList.remove("hidden");
    bottomBarCenter?.classList.add("hidden");
    if (deleteWrapper) deleteWrapper.style.display = "none";
  }

  // Wheel room: standalone wheel with manual entries only
  state.isWheelRoom = roomCode === "Wheel";
  if (state.isWheelRoom) {
    initWheelRoom();
  }

  resetPresenceTracking(); // Seed join/leave baseline for this room (no cue on first tick)
  // Permission session — ฟังสิทธิ์ของตัวเองแบบ real-time (super admin room ไม่ใช่ห้อง
  // poker → ไม่ต้องฟัง ประหยัด read; ห้อง Wheel/TQM ฟังได้เพราะ memberId null → default)
  if (!state.isSuperAdmin) {
    initPermissionSession({
      roomId: roomCode,
      actualRole: state.currentRole ?? "dev",
      memberId: state.currentUser?.memberId ?? null,
    });
    // Real-time: super admin ให้/เพิกถอนสิทธิ์กลางห้อง → UI เปลี่ยนทันทีไม่ต้อง refresh
    // (permission เปลี่ยนไม่แตะข้อมูลห้อง จึงไม่มี room tick เกิดเอง — ต้อง re-render เอง)
    // initPermissionSession ถอน subscription เดิมให้แล้ว → ไม่มี listener stacking
    unsubPermissions?.();
    unsubPermissions = onPermissionsChanged(() => {
      rerenderFromLastRoomData(); // ปุ่ม reveal/reset/kick/save/การ์ดโหวต ฯลฯ
      applyFeatureFlags(); // bottom bar (chat/react/sound), ลบห้อง, ล้างไมค์
      syncChatInputState(); // ช่องแชท enable/disable ตามสิทธิ์ chat_send
    });
  }
  listenRoom();
  if (!state.isSuperAdmin) listenPermissions(); // Admin room doesn't need PO permission listener
  initChat(); // isReinit = false → sets joinedAt
  sendSystemMessage(`${state.currentUser!.name} เข้าร่วมแล้ว`);
}

/** Initialize standalone Wheel room — move wheel DOM into main content area */
function initWheelRoom(): void {
  // Hide poker UI
  const votingStatus = document.querySelector(".voting-status");
  const votingSection = document.querySelector(".voting-section");
  const adminControls = document.querySelector(".admin-controls");
  const participantsSection = document.querySelector(".participants-section");
  votingStatus?.classList.add("hidden");
  votingSection?.classList.add("hidden");
  adminControls?.classList.add("hidden");
  participantsSection?.classList.add("hidden");

  // Show React, Sound, Chat on bottom bar — hide only Wheel button + delete room
  const deleteWrapper = document.getElementById("delete-room-wrapper");
  const btnWheel = document.getElementById("btn-wheel");
  btnWheel?.classList.add("hidden");
  if (deleteWrapper) deleteWrapper.style.display = "none";

  // Move wheel panel contents into main content section
  const wheelRoomSection = document.getElementById("wheel-room-section");
  const wheelPanel = document.getElementById("wheel-panel");
  const wheelHeader = wheelPanel?.querySelector(".wheel-header");
  const wheelBody = wheelPanel?.querySelector(".wheel-body");
  if (wheelRoomSection && wheelHeader && wheelBody) {
    wheelRoomSection.appendChild(wheelHeader);
    wheelRoomSection.appendChild(wheelBody);
    wheelRoomSection.classList.remove("hidden");

    // Wrap controls + entries into a right sidebar div
    const sidebar = document.createElement("div");
    sidebar.className = "wheel-room-sidebar";
    const children = Array.from(wheelBody.children);
    for (const child of children) {
      if ((child as HTMLElement).id === "wheel-canvas-container") continue;
      if ((child as HTMLElement).classList?.contains("wheel-pointer")) continue;
      sidebar.appendChild(child);
    }
    wheelBody.appendChild(sidebar);
  }
  // Hide the slide-in panel shell
  wheelPanel?.classList.add("hidden");

  // Hide close button (wheel is main content, no need to close)
  const btnWheelClose = document.getElementById("btn-wheel-close");
  btnWheelClose?.classList.add("hidden");

  // Init wheel in manual-only mode (no Firebase member fetch)
  initWheelManual();
}

/** Destroy standalone Wheel room — move DOM back and restore UI */
function destroyWheelRoom(): void {
  const wheelRoomSection = document.getElementById("wheel-room-section");
  const wheelPanel = document.getElementById("wheel-panel");

  // Unwrap sidebar: move children back to wheel-body before moving DOM
  const sidebar = wheelRoomSection?.querySelector(".wheel-room-sidebar");
  const wheelBody = wheelRoomSection?.querySelector(".wheel-body");
  if (sidebar && wheelBody) {
    const children = Array.from(sidebar.children);
    for (const child of children) {
      wheelBody.appendChild(child);
    }
    sidebar.remove();
  }

  // Move wheel DOM back to the aside panel
  const wheelHeader = wheelRoomSection?.querySelector(".wheel-header");
  if (wheelPanel && wheelHeader && wheelBody) {
    wheelPanel.insertBefore(
      wheelBody,
      wheelPanel.querySelector(".wheel-resize-handle")?.nextSibling || null,
    );
    wheelPanel.insertBefore(wheelHeader, wheelPanel.firstChild);
  }
  wheelRoomSection?.classList.add("hidden");
  wheelPanel?.classList.remove("hidden");

  // Restore close button
  const btnWheelClose = document.getElementById("btn-wheel-close");
  btnWheelClose?.classList.remove("hidden");

  // Restore hidden sections
  document.querySelector(".voting-status")?.classList.remove("hidden");
  document.querySelector(".voting-section")?.classList.remove("hidden");
  document.querySelector(".admin-controls")?.classList.remove("hidden");
  document.querySelector(".participants-section")?.classList.remove("hidden");
  const bottomBarCenter = document.querySelector(".bottom-bar-center");
  bottomBarCenter?.classList.remove("hidden");
  const btnWheel = document.getElementById("btn-wheel");
  btnWheel?.classList.remove("hidden");
  const deleteWrapper = document.getElementById("delete-room-wrapper");
  if (deleteWrapper) deleteWrapper.style.display = "";
}

/** Cancel onDisconnect handlers for the given room — prevents stale writes after leaving */
function cancelOnDisconnect(roomCode: string, uid: string): void {
  try {
    onDisconnect(ref(db, `rooms/${roomCode}/users/${uid}/online`)).cancel();
    onDisconnect(ref(db, `rooms/${roomCode}/typing/${uid}`)).cancel();
  } catch {
    // cancel() can throw if the handler was already removed — ignore
  }
}

export function handleLeave(skipMessage = false): void {
  if (!state.currentRoom || !state.currentUser) return;
  const leavingName = state.currentUser.name;
  const leavingRealName = state.currentUser.realName ?? null;
  const leavingMemberId = state.currentUser.memberId ?? null;
  const roomCode = state.currentRoom;
  const uid = state.currentUser.uid;
  const role = state.currentRole;
  cancelUnlockTimer();
  cancelOnDisconnect(roomCode, uid);
  if (!skipMessage) sendSystemMessage(`${leavingName} ออกจากห้อง`);
  destroyChat();
  if (state.isWheelRoom) {
    resetWheelRoomOnLeave(); // req 4-5: clear cache + history → re-entry starts from defaults
    destroyWheelRoom();
  }
  destroyWheel();
  // Clean up any lingering modals (not-voted / history / splash / confirm)
  document.getElementById("not-voted-modal")?.remove();
  document.getElementById("task-history-modal")?.remove();
  document.getElementById("save-splash")?.remove();
  document.getElementById("confirm-modal")?.remove();
  // หยุด pulse+bounce โลโก้ ClickUp + ทิ้ง snapshot เตือน task ของห้องเก่า —
  // กัน animation/snapshot ค้างตามไปห้องถัดไป (ห้องใหม่ตั้งค่าใหม่จาก room tick แรก)
  resetClickUpAttention();
  if (state.isSuperAdmin) destroySuperAdminPanel();
  destroyPermissionSession(); // ถอน listener สิทธิ์ — กัน permission ห้องเก่าปนมาห้องใหม่
  unsubPermissions?.(); // (destroyPermissionSession emit อยู่แล้ว — ถอน subscription ให้เรียบร้อย)
  unsubPermissions = null;
  state.isSuperAdmin = false;
  state.isWheelRoom = false;
  // Restore bottom bar center that was hidden in admin room
  const bottomBarCenter = document.querySelector(".bottom-bar-center");
  bottomBarCenter?.classList.remove("hidden");
  // Restore sections hidden in admin room
  document.querySelector(".voting-status")?.classList.remove("hidden");
  document.querySelector(".voting-section")?.classList.remove("hidden");
  document.querySelector(".admin-controls")?.classList.remove("hidden");
  document.querySelector(".participants-section")?.classList.remove("hidden");
  if (roomListenerRef) {
    off(roomListenerRef);
    roomListenerRef = null;
  }
  if (permissionsListenerRef) {
    off(permissionsListenerRef);
    permissionsListenerRef = null;
  }
  resetPresenceTracking(); // Clear join/leave baseline so rejoining seeds fresh
  localStorage.removeItem("scrum-poker-room");
  state.currentRoom = null;
  state.currentUser = null;
  state.selectedCard = null;
  state.activeCard = null;
  // เคลียร์ state ที่เป็น "ของเซสชันในห้อง" ให้หมด — เดิมไม่รีเซ็ตทั้ง 3 ตัวนี้ทำให้
  // ค้างข้ามห้อง: currentRole ทำให้ isPO()/isRoomAdmin() ยัง true บน landing page,
  // noNeedTask ทำให้แถบเตือน "ดึง Task ก่อน" ถูกซ่อนถาวรในห้องถัดไป (req 13),
  // selectedCardCustom ทำให้การ์ด custom โดนไฮไลต์เกินจริงหลังเข้าห้องใหม่
  state.currentRole = null;
  state.noNeedTask = false;
  state.selectedCardCustom = false;
  noNeedTaskCheckbox.checked = false;
  showPage("landing");
  window.history.replaceState(null, "", window.location.pathname);

  // Set offline + left flag, keep user record for wheel/history.
  // `left: true` distinguishes intentional Leave from a tab close/unload
  // (which only sets online:false). The poker list hides left users but
  // still shows offline ones; wheel shows both.
  // Skip when deleting room (room already removed, no need to write)
  if (!skipMessage) {
    set(ref(db, `rooms/${roomCode}/users/${uid}`), {
      name: leavingName,
      // realName = identity จาก member list — join เขียนมาแล้ว leave ต้องเก็บต่อ
      // เดิมไม่เขียนทำให้ record คนที่ออกแล้ว realName หาย (history/wheel อ่านไม่ได้)
      realName: leavingRealName,
      // memberId เก็บต่อเหมือนกัน — record คนที่ออกแล้วยังถูกอ่านโดยระบบ permission/history
      memberId: leavingMemberId,
      role: role,
      vote: null,
      online: false,
      left: true,
      lastSeen: serverTimestamp(),
    })
      .then(() => cleanupIfRoomEmpty(roomCode))
      .catch(console.error);
  }
}

/** ปลุก backend (Render free tier หลับถ้าไม่มี request 15 นาที) — ยิงครั้งเดียว
 *  ตอนเข้าห้อง แบบ fire-and-forget ไม่รอผล (GET /health ไม่มี side effect)
 *  ใครก็ตามเข้าห้อง = ปลุกก่อน ไม่ต้องรอ PO จะกดดึง task */
let backendPrewarmed = false;
function prewarmBackend(): void {
  if (backendPrewarmed) return;
  backendPrewarmed = true;
  // ENV ขาด → "" (same-origin) แทน undefined — ดูคอมเมนต์เดียวกันใน clickup.ts
  const backendUrl = import.meta.env.VITE_BACKEND_URL ?? "";
  void fetch(`${backendUrl}/health`, { method: "GET" }).catch(() => {});
}

export function listenRoom(): void {
  prewarmBackend();
  if (roomListenerRef) {
    off(roomListenerRef);
    roomListenerRef = null;
  }
  roomListenerRef = ref(db, `rooms/${state.currentRoom}`);
  onValue(roomListenerRef, (snap) => {
    if (!snap.exists()) {
      showToast("Room closed");
      handleLeave(true);
      return;
    }
    const data = snap.val() as RoomData;

    // ── Check if current user was kicked ──
    if (state.currentUid && data.kicked && data.kicked[state.currentUid]) {
      remove(ref(db, `rooms/${state.currentRoom}/kicked/${state.currentUid}`));
      showToast("🥾 คุณถูกเตะออกจากห้องโดย PO");
      handleLeave(true);
      return;
    }

    // ── Feature flags from Firebase ──
    const newFeatures: FeatureFlags = data.features
      ? {
          poker: data.features.poker ?? true,
          chat: data.features.chat ?? true,
          react: data.features.react ?? true,
          sound: data.features.sound ?? true,
          wheel: data.features.wheel ?? true,
          speakerRotate: data.features.speakerRotate ?? true,
          clickup: data.features.clickup ?? true,
        }
      : { poker: true, chat: true, react: true, sound: true, wheel: true, speakerRotate: true, clickup: true };

    const featuresChanged =
      prevFeatures.poker !== newFeatures.poker ||
      prevFeatures.chat !== newFeatures.chat ||
      prevFeatures.react !== newFeatures.react ||
      prevFeatures.sound !== newFeatures.sound ||
      prevFeatures.wheel !== newFeatures.wheel ||
      prevFeatures.speakerRotate !== newFeatures.speakerRotate ||
      prevFeatures.clickup !== newFeatures.clickup;

    // Only re-init listeners when chat/react/sound flags changed (not poker/wheel)
    const listenersChanged =
      prevFeatures.chat !== newFeatures.chat ||
      prevFeatures.react !== newFeatures.react ||
      prevFeatures.sound !== newFeatures.sound;

    if (featuresChanged) {
      FEATURES.poker = newFeatures.poker;
      FEATURES.chat = newFeatures.chat;
      FEATURES.react = newFeatures.react;
      FEATURES.sound = newFeatures.sound;
      FEATURES.wheel = newFeatures.wheel;
      FEATURES.speakerRotate = newFeatures.speakerRotate;
      FEATURES.clickup = newFeatures.clickup;
      prevFeatures = { ...newFeatures };
      // Re-init chat/react/sound listeners only when those flags changed
      // isReinit = true → shows all messages (joinedAt = 0)
      if (listenersChanged && state.currentRoom) initChat(true);
      applyFeatureFlags();
    }

    // Always update settings modal if open (features + auto-unlock)
    updateSettingsFeatureState(newFeatures, data.autoUnlockSeconds);

    updateUI(data);
  });
}

/** Listen to admin/featurePermissions for the current room — updates settings modal reactively */
function listenPermissions(): void {
  if (permissionsListenerRef) {
    off(permissionsListenerRef);
    permissionsListenerRef = null;
  }
  if (!state.currentRoom) return;
  permissionsListenerRef = ref(
    db,
    `admin/featurePermissions/${state.currentRoom}`,
  );
  onValue(permissionsListenerRef, (snap) => {
    const permissions: FeaturePermissions = snap.exists()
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
    const autoUnlockEditable = snap.exists()
      ? (snap.val().autoUnlockEditable ?? true)
      : true;
    updateSettingsPermissions(permissions, autoUnlockEditable);
  });
}

// ===== Room-empty cleanup (item 6) =====

async function cleanupIfRoomEmpty(roomCode: string): Promise<void> {
  try {
    const usersSnap = await get(ref(db, `rooms/${roomCode}/users`));
    if (!usersSnap.exists()) return; // Room already deleted
    const users = usersSnap.val() as Record<string, User>;
    const onlineCount = Object.values(users).filter(
      (u) => u.online !== false,
    ).length;
    if (onlineCount === 0) {
      const updates: Record<string, unknown> = {};
      // Delete ephemeral data
      [
        "messages",
        "typing",
        "liveReactions",
        "sounds",
        "drinkers",
        "kicked",
        "wheelHistory",
        "speakerCounts",
        "activeTask",
      ].forEach((key) => {
        updates[key] = null;
      });
      // Reset votes
      Object.keys(users).forEach((uid) => {
        updates[`users/${uid}/vote`] = null;
      });
      updates["revealed"] = false;
      updates["locked"] = false;
      await update(ref(db, `rooms/${roomCode}`), updates);
      console.log(`[Cleanup] Room ${roomCode} empty — cleaned ephemeral data`);
    }
  } catch (err) {
    console.error("[Cleanup] Error:", err);
  }
}

export async function handleDeleteRoom(): Promise<void> {
  if (!state.currentRoom || !can("room_delete")) return;
  await remove(ref(db, `rooms/${state.currentRoom}`));
  handleLeave(true);
  showToast("🧹 ล้างห้องแล้ว ทุกคนถูกให้ออกจากห้อง");
}

export function setupBeforeUnload(): void {
  window.addEventListener("beforeunload", () => {
    if (!state.currentRoom || !state.currentUser) return;
    set(
      ref(
        db,
        `rooms/${state.currentRoom}/users/${state.currentUser.uid}/online`,
      ),
      false,
    );
    remove(
      ref(db, `rooms/${state.currentRoom}/typing/${state.currentUser.uid}`),
    );
  });
}

// ===== Scheduled Cleanup (item 7) =====

let cleanupInterval: ReturnType<typeof setInterval> | null = null;

/** Start the periodic cleanup check — called from app.ts init */
export function startCleanupScheduler(): void {
  if (cleanupInterval) return; // Guard: already running
  checkCleanup();
  // Check every 60 seconds
  cleanupInterval = setInterval(checkCleanup, 60_000);
}

// ===== Force Refresh (via Firebase RTDB) =====

/** Listen for force refresh version — reload all clients when changed
 *  reload เฉพาะเมื่อ remote เป็นรุ่นใหม่กว่าจริงๆ (มี deploy ใหม่) และยังไม่เคย reload
 *  ให้ remote เวอร์ชันนี้ — กันลูป reload วนไปเรื่อยๆ ตอน dev (local ใหม่กว่า prod)
 *  ทั้งกันเคส prod เก่า reload แล้วยังได้โค้ดเก่า (cache) อยู่ */
export function listenForceRefresh(): void {
  destroyForceRefreshListener();
  forceRefreshRef = ref(db, "settings/forceRefreshVersion");
  onValue(forceRefreshRef, (snap) => {
    const remoteVersion = snap.val() as string | null;
    if (remoteVersion && remoteVersion > APP_VERSION) {
      const seenKey = "scrum-poker-force-refreshed";
      if (localStorage.getItem(seenKey) === remoteVersion) return; // รอบนี้ reload ไปแล้ว
      localStorage.setItem(seenKey, remoteVersion);
      console.log(
        `[ForceRefresh] Remote=${remoteVersion}, Local=${APP_VERSION} — reloading`,
      );
      location.reload();
    }
  });
}

/** Write current APP_VERSION to Firebase so old clients trigger force refresh
 *  - dev server ไม่เขียน: กัน local (รุ่นใหม่ ยังไม่ deploy) สู้กับ prod จนกลายเป็น
 *    ping-pong reload วนไม่จบ (prod เขียน v1 กลับมา → local reload → เขียน v2 ใหม่…)
 *  - prod เขียนเฉพาะเวอร์ชันสูงกว่า (อัปเกรดอย่างเดียว ไม่กดฝั่งอื่นตกเวอร์ชัน) */
export function writeForceRefreshVersion(): void {
  if (import.meta.env.DEV) return;
  void get(ref(db, "settings/forceRefreshVersion"))
    .then((snap) => {
      const remote = snap.val() as string | null;
      if (!remote || remote < APP_VERSION) {
        void set(ref(db, "settings/forceRefreshVersion"), APP_VERSION);
      }
    })
    .catch((err) => console.error("[ForceRefresh] Write check failed:", err));
}

/** Clean up force refresh listener */
function destroyForceRefreshListener(): void {
  if (forceRefreshRef) {
    off(forceRefreshRef);
    forceRefreshRef = null;
  }
}

async function checkCleanup(): Promise<void> {
  try {
    const settingsSnap = await get(ref(db, "settings"));
    if (!settingsSnap.exists()) return;
    const settings = settingsSnap.val();
    const cleanupTime = settings.cleanupTime as string | undefined;
    if (!cleanupTime) return;

    const now = new Date();
    const today = formatDate(now);

    // Already cleaned today
    if (settings.lastCleanupDate === today) return;

    // Parse cleanup time (HH:mm)
    const [hours, minutes] = cleanupTime.split(":").map(Number);
    const cleanupDate = new Date(now);
    cleanupDate.setHours(hours, minutes, 0, 0);

    // Current time is past the scheduled cleanup time
    if (now >= cleanupDate) {
      // Random delay 0-30s to spread across multiple clients
      const delay = Math.floor(Math.random() * 30000);
      await new Promise((r) => setTimeout(r, delay));
      // Re-check: another client may have already cleaned
      const recheckSnap = await get(ref(db, "settings/lastCleanupDate"));
      if (recheckSnap.exists() && recheckSnap.val() === today) return;
      await performCleanup(today);
    }
  } catch (err) {
    console.error("[ScheduledCleanup] Error:", err);
  }
}

/** Manual clear-all triggered by admin — deletes all rooms, kicks everyone out */
export async function handleClearAllRooms(): Promise<void> {
  // Close settings modal first
  closeSettings();
  // Leave current room (skip "Room closed" toast for self)
  handleLeave(true);
  // Delete all rooms — every other client gets "Room closed" + kicked out
  await remove(ref(db, "rooms"));
  clearAllWheelCache(); // req 4: reset wheels to defaults on this browser
  const today = formatDate(new Date());
  await update(ref(db, "settings"), { lastCleanupDate: today });
  showToast("🗑 เคลียร์ข้อมูลทุกห้องแล้ว ทุกคนถูกออกจากห้อง");
}

async function performCleanup(todayStr: string): Promise<void> {
  try {
    // Behaves like "Clear all" (req 4): delete every room entirely. All clients
    // get "Room closed" and are kicked; on rejoin the poker wheel resets to
    // defaults via the member-fingerprint check, and the Wheel room starts fresh.
    // Safe because nobody uses the app after hours — set cleanupTime off-hours.
    await remove(ref(db, "rooms"));
    await update(ref(db, "settings"), { lastCleanupDate: todayStr });
    console.log(`[ScheduledCleanup] Cleared all rooms at ${todayStr}`);
  } catch (err) {
    console.error("[ScheduledCleanup] Perform error:", err);
  }
}

function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
