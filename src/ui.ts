import { db, ref, get, update } from "./firebase";
import { state, isSuperAdmin } from "./state";
import {
  toastEl,
  settingsModal,
  settingsInput,
  landingPage,
  roomPage,
  btnToggleTheme,
  usernameInput,
  roleSelect,
  adminSettings,
  featurePoker,
  featureChat,
  featureReact,
  featureSound,
  featureWheel,
  featureSpeaker,
  featureClickup,
  cleanupTimeInput,
  btnBarChat,
  btnBarReact,
  reactPickerBar,
  btnBarSound,
  soundPickerBar,
  muteOthersSound,
  btnWheel,
  toggleLabelPoker,
  toggleLabelChat,
  toggleLabelReact,
  toggleLabelSound,
  toggleLabelWheel,
  toggleLabelSpeaker,
  toggleLabelClickup,
} from "./dom";
import { TOAST_DURATION_MS, AUTO_UNLOCK_SECONDS, FEATURES } from "./config";
import { DEFAULT_POKER_CARDS } from "./constants";
import { can } from "./permissions/session";
import type { PermissionKey } from "./permissions/types";
import { hasConfiguredCards } from "./utils";
import type { User, FeatureFlags, FeaturePermissions, ConfirmModalOptions, CardDef } from "./types";
import { forceCloseChat } from "./chat";
import { forceCloseWheel } from "./wheel";
import { loadFeaturePermissions } from "./admin";
import { renderSoundShortcutSlots } from "./sounds";

export function showPage(page: "landing" | "room"): void {
  landingPage.classList.remove("active");
  roomPage.classList.remove("active");
  if (page === "landing") landingPage.classList.add("active");
  else roomPage.classList.add("active");
}

let toastTimeout: ReturnType<typeof setTimeout>;
let toastHideTimeout: ReturnType<typeof setTimeout>;
export function showToast(msg: string): void {
  // เคลียร์ทั้ง timer หลักและ timer ซ่อน (300ms หลังตัวหลัก) — เดิมเคลียร์แค่ตัวหลัก
  // toast ใหม่ที่เข้ามาช่วง 300ms นั้นจะโดน timer เก่าซ่อนทิ้งก่อนเวลา
  clearTimeout(toastTimeout);
  clearTimeout(toastHideTimeout);
  toastEl.textContent = msg;
  toastEl.classList.remove("hidden");
  toastEl.classList.add("show");
  toastTimeout = setTimeout(() => {
    toastEl.classList.remove("show");
    toastHideTimeout = setTimeout(() => toastEl.classList.add("hidden"), 300);
  }, TOAST_DURATION_MS);
}

export function loadTheme(): void {
  const saved = localStorage.getItem("scrum-poker-theme");
  if (saved === "light") {
    document.documentElement.setAttribute("data-theme", "light");
    btnToggleTheme.textContent = "🌙";
  }
}

export function toggleTheme(): void {
  const isDark =
    document.documentElement.getAttribute("data-theme") !== "light";
  const next = isDark ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("scrum-poker-theme", next);
  btnToggleTheme.textContent = isDark ? "🌙" : "☀️";
}

export function loadUsername(): void {
  const saved = localStorage.getItem("scrum-poker-username");
  if (saved) usernameInput.value = saved;
  const savedRole = localStorage.getItem("scrum-poker-role");
  if (savedRole) roleSelect.value = savedRole;
}

export function saveUsername(name: string): void {
  localStorage.setItem("scrum-poker-username", name);
  localStorage.setItem("scrum-poker-role", roleSelect.value);
}

/** Map feature toggle → permission key (สิทธิ์ "ตั้งค่า" แยกจาก "ใช้ฟีเจอร์" —
 *  member อาจใช้ chat ได้แต่ตั้งค่าเปิด/ปิด chat ของห้องไม่ได้) */
const SETTINGS_TOGGLE_FEATURES: [keyof FeaturePermissions, PermissionKey][] = [
  ["poker", "settings_toggle_poker"],
  ["chat", "settings_toggle_chat"],
  ["react", "settings_toggle_reaction"],
  ["sound", "settings_toggle_sound"],
  ["wheel", "settings_toggle_wheel"],
  ["speakerRotate", "settings_toggle_speaker_rotation"],
  ["clickup", "settings_toggle_clickup"],
];

/** Apply admin permission to a feature toggle — disable + show badge if not allowed */
function applyPermissionToToggle(
  checkbox: HTMLInputElement,
  toggleLabel: HTMLElement,
  allowed: boolean
): void {
  const badge = toggleLabel.querySelector(".admin-only-badge");
  if (!allowed) {
    checkbox.disabled = true;
    toggleLabel.classList.add("disabled");
    badge?.classList.remove("hidden");
  } else {
    checkbox.disabled = false;
    toggleLabel.classList.remove("disabled");
    badge?.classList.add("hidden");
  }
}

/** Real-time: update settings modal checkboxes when permissions change from super admin */
export function updateSettingsPermissions(permissions: FeaturePermissions, autoUnlockEditable?: boolean): void {
  applyPermissionToToggle(featurePoker, toggleLabelPoker, permissions.poker);
  applyPermissionToToggle(featureChat, toggleLabelChat, permissions.chat);
  applyPermissionToToggle(featureReact, toggleLabelReact, permissions.react);
  applyPermissionToToggle(featureSound, toggleLabelSound, permissions.sound);
  applyPermissionToToggle(featureWheel, toggleLabelWheel, permissions.wheel);
  applyPermissionToToggle(featureSpeaker, toggleLabelSpeaker, permissions.speakerRotate);
  applyPermissionToToggle(featureClickup, toggleLabelClickup, permissions.clickup);
  // Auto-unlock input: disable if super admin locked it
  if (autoUnlockEditable !== undefined) {
    settingsInput.disabled = !autoUnlockEditable;
    const autoUnlockGroup = document.getElementById("settings-auto-unlock-group");
    if (!autoUnlockEditable) {
      autoUnlockGroup?.classList.add("disabled");
    } else {
      autoUnlockGroup?.classList.remove("disabled");
    }
  }
}

/** Real-time: update settings modal when feature state changes from super admin or PO */
export function updateSettingsFeatureState(features: FeatureFlags, autoUnlockSeconds?: number): void {
  featurePoker.checked = features.poker;
  featureChat.checked = features.chat;
  featureReact.checked = features.react;
  featureSound.checked = features.sound;
  featureWheel.checked = features.wheel;
  featureSpeaker.checked = features.speakerRotate;
  featureClickup.checked = features.clickup;
  // Update auto-unlock input if value provided — but NOT while the modal is open,
  // because PO may be editing it (openSettings loads the value on open already).
  // Without this guard, every room tick overwrites the in-progress edit → "didn't save".
  if (autoUnlockSeconds !== undefined && !settingsModal.classList.contains("active")) {
    settingsInput.value = String(autoUnlockSeconds);
  }
  // Update user settings visibility based on sound feature
  const userSettings = document.getElementById("user-settings");
  if (userSettings) {
    userSettings.classList.toggle("hidden", !FEATURES.sound);
  }
}

/** Fill the super-admin poker-cards config form (10 slots = 2 rows × 5).
 *  `cards` null/empty → seed with DEFAULT_POKER_CARDS. Excess entries beyond 10
 *  slots are dropped; missing slots left blank (empty point → card hidden). */
export function fillPokerCardsForm(cards: CardDef[] | null): void {
  const container = document.getElementById("poker-cards-config");
  if (!container) return;
  const slots = Array.from(container.querySelectorAll<HTMLElement>(".pc-slot"));
  // If every stored slot is empty (admin cleared all), show the default seed so
  // the form matches what poker renders.
  const source = hasConfiguredCards(cards)
    ? (cards as CardDef[]).slice(0, slots.length)
    : DEFAULT_POKER_CARDS;
  slots.forEach((slot, i) => {
    const point = slot.querySelector<HTMLInputElement>(".pc-point");
    const desc = slot.querySelector<HTMLInputElement>(".pc-desc");
    const card = source[i];
    if (point) point.value = card ? card.value : "";
    if (desc) desc.value = card ? card.label : "";
  });
}

/** Toggle the super-admin poker save button: disabled when no slot carries a
 *  point value. Prevents saving an all-empty config (which would wipe the live
 *  cards) — the existing DB config stays in effect until a non-empty one is saved. */
export function refreshPokerSaveButton(): void {
  const container = document.getElementById("poker-cards-config");
  const saveBtn = document.getElementById("btn-super-admin-save-cards") as HTMLButtonElement | null;
  if (!container || !saveBtn) return;
  const anyPoints = Array.from(container.querySelectorAll<HTMLInputElement>(".pc-point"))
    .some((i) => i.value.trim() !== "");
  // The custom card counts as a usable card too — allow saving a custom-only config.
  const customOn = (document.getElementById("poker-custom-enabled") as HTMLInputElement | null)?.checked ?? false;
  saveBtn.disabled = !(anyPoints || customOn);
}

/** True ขณะ openSettings กำลังโหลดค่าจาก DB — กัน PO กด save ก่อนค่าโหลดเสร็จ
 *  (ค่า default ใน HTML checkbox/input อาจทับค่าจริง → flip feature state) */
let settingsLoading = false;
/** Generation counter — กัน re-entrancy: open→close→open เร็วๆ ทำให้ finally ของรอบเก่า
 *  ไป reset loading ของรอบใหม่ก่อนเวลา  เช็ค gen ใน finally ให้เคลียร์เฉพาะรอบล่าสุด */
let settingsLoadGen = 0;

/** Disable ปุ่ม save ทั้งหมดใน modal ตอนกำลังโหลด (ใช้สไตล์ .btn:disabled ที่มีอยู่แล้ว) */
function setSettingsLoading(loading: boolean): void {
  settingsLoading = loading;
  for (const id of [
    "btn-settings-save",
    "btn-super-admin-save-cleanup",
    "btn-super-admin-save-cards",
  ]) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = loading;
  }
}

/** โหลดค่าตั้งค่าระบบ (เวลาเคลียร์ข้อมูล + การ์ดโป๊กเกอร์ + การ์ด Custom) จาก DB
 *  ใส่ฟอร์ม — ใช้ทั้งตอนเปิด settings modal (super admin) และหน้า "การตั้งค่าระบบ"
 *  ใน back-office (admin room sidebar) */
export async function loadSuperAdminSettingsData(): Promise<void> {
  const gen = ++settingsLoadGen;
  setSettingsLoading(true);
  try {
    const [cleanupSnap, cardsSnap, customSnap, customDescSnap] = await Promise.all([
      get(ref(db, `settings/cleanupTime`)),
      get(ref(db, "settings/pokerCards")),
      get(ref(db, "settings/pokerCustomCard")),
      get(ref(db, "settings/pokerCustomCardDesc")),
    ]);
    cleanupTimeInput.value = cleanupSnap.exists() ? cleanupSnap.val() : "19:00";
    fillPokerCardsForm(
      cardsSnap.exists() && Array.isArray(cardsSnap.val()) ? cardsSnap.val() : null
    );
    refreshPokerSaveButton();
    const customToggle = document.getElementById("poker-custom-enabled") as HTMLInputElement | null;
    if (customToggle) customToggle.checked = !!customSnap.val();
    const customDescInput = document.getElementById("poker-custom-desc") as HTMLInputElement | null;
    if (customDescInput) {
      customDescInput.value =
        typeof customDescSnap.val() === "string" ? customDescSnap.val() : "";
    }
  } finally {
    if (gen === settingsLoadGen) setSettingsLoading(false);
  }
}

export async function openSettings(): Promise<void> {
  if (!state.currentRoom) return;

  // Super admin (admin room) — show DB Report, cleanup time, clear all, README
  if (isSuperAdmin()) {
    document.getElementById("btn-settings-save")!.classList.add("hidden");
    document.getElementById("settings-auto-unlock-group")?.classList.add("hidden");
    document.getElementById("user-settings")?.classList.add("hidden");
    adminSettings.classList.add("hidden");
    document.getElementById("super-admin-settings")?.classList.remove("hidden");

    // เปิด modal ทันทีหลังตั้ง section visibility — ข้อมูลโหลด async ทีหลัง
    // (กัน race ที่ modal โผล่ช้าจนคลิกไปตกบน backdrop → modal ปิดเอง)
    settingsModal.classList.add("active");
    await loadSuperAdminSettingsData();
    return;
  }

  document.getElementById("super-admin-settings")?.classList.add("hidden");

  // Sync section visibility ตาม permission ก่อน — แล้วค่อยเปิด modal (ไม่ flash section ผิด)
  // ส่วนตั้งค่าเปิดให้ผู้มีสิทธิ์ settings อย่างน้อย 1 อย่าง (PO ตาม template + ผู้ได้รับมอบ)
  const canAutoUnlock = can("settings_auto_unlock");
  const anyTogglePerm = SETTINGS_TOGGLE_FEATURES.some(([, key]) => can(key));
  const anySettingsPerm = canAutoUnlock || anyTogglePerm;
  document.getElementById("btn-settings-save")!.classList.toggle("hidden", !anySettingsPerm);
  document.getElementById("settings-auto-unlock-group")!.classList.toggle("hidden", !canAutoUnlock);

  const userSettings = document.getElementById("user-settings")!;
  userSettings.classList.toggle("hidden", !FEATURES.sound);
  if (FEATURES.sound) {
    muteOthersSound.checked = localStorage.getItem("scrum-poker-mute-others") === "true";
    const sw = muteOthersSound.nextElementSibling;
    if (sw) sw.setAttribute("aria-checked", String(muteOthersSound.checked));
    renderSoundShortcutSlots();
  }

  adminSettings.classList.toggle("hidden", !anyTogglePerm);

  // เปิด modal ทันทีหลังตั้ง section visibility — ข้อมูลโหลด async ทีหลัง
  settingsModal.classList.add("active");
  const gen = ++settingsLoadGen;
  setSettingsLoading(true);
  try {
    // Async: โหลดค่า admin-only fields แบบ parallel (1 round-trip แทน 4 sequential)
    if (anySettingsPerm) {
      const [autoSnap, featuresSnap, cleanupSnap, permissions] = await Promise.all([
        get(ref(db, `rooms/${state.currentRoom}/autoUnlockSeconds`)),
        get(ref(db, `rooms/${state.currentRoom}/features`)),
        get(ref(db, `settings/cleanupTime`)),
        loadFeaturePermissions(state.currentRoom!),
      ]);
      // อย่าเขียนทับถ้า PO กำลังแก้อยู่แล้ว (กัน race: async load มาถึงช้ากว่าการพิมพ์)
      if (document.activeElement !== settingsInput) {
        settingsInput.value = String(
          autoSnap.exists() ? autoSnap.val() : AUTO_UNLOCK_SECONDS
        );
      }
      if (featuresSnap.exists()) {
        const f = featuresSnap.val();
        featurePoker.checked = f.poker ?? true;
        featureChat.checked = f.chat ?? true;
        featureReact.checked = f.react ?? true;
        featureSound.checked = f.sound ?? true;
        featureWheel.checked = f.wheel ?? true;
        featureSpeaker.checked = f.speakerRotate ?? true;
        featureClickup.checked = f.clickup ?? true;
      } else {
        featurePoker.checked = true;
        featureChat.checked = true;
        featureReact.checked = true;
        featureSound.checked = true;
        featureWheel.checked = true;
        featureSpeaker.checked = true;
        featureClickup.checked = true;
      }
      applyPermissionToToggle(featurePoker, toggleLabelPoker, permissions.poker);
      applyPermissionToToggle(featureChat, toggleLabelChat, permissions.chat);
      applyPermissionToToggle(featureReact, toggleLabelReact, permissions.react);
      applyPermissionToToggle(featureSound, toggleLabelSound, permissions.sound);
      applyPermissionToToggle(featureWheel, toggleLabelWheel, permissions.wheel);
      applyPermissionToToggle(featureSpeaker, toggleLabelSpeaker, permissions.speakerRotate);
      applyPermissionToToggle(featureClickup, toggleLabelClickup, permissions.clickup);
      // สิทธิ์ระดับสมาชิก (settings_toggle_*) ซ้อนอีกชั้น: super admin ไม่ล็อก แต่
      // member ไม่มีสิทธิ์ toggle feature นั้น → disable ด้วย (badge แสดงจาก layer
      // super admin เท่านั้น — layer นี้เงียบ ๆ กันสับสนว่าเป็น admin-only)
      const memberToggleBoxes: [HTMLInputElement, PermissionKey][] = [
        [featurePoker, "settings_toggle_poker"],
        [featureChat, "settings_toggle_chat"],
        [featureReact, "settings_toggle_reaction"],
        [featureSound, "settings_toggle_sound"],
        [featureWheel, "settings_toggle_wheel"],
        [featureSpeaker, "settings_toggle_speaker_rotation"],
        [featureClickup, "settings_toggle_clickup"],
      ];
      for (const [box, permKey] of memberToggleBoxes) {
        if (!box.disabled && !can(permKey)) box.disabled = true;
      }
      cleanupTimeInput.value = cleanupSnap.exists() ? cleanupSnap.val() : "19:00";
    }
  } finally {
    if (gen === settingsLoadGen) setSettingsLoading(false);
  }
}

export function closeSettings(): void {
  settingsModal.classList.remove("active");
}

export async function saveSettings(): Promise<void> {
  if (!state.currentRoom) return;
  // กันกด save ก่อน DB โหลดเสร็จ (ค่าใน form ยังเป็น default → จะทับค่าจริง)
  if (settingsLoading) {
    showToast("⏳ กำลังโหลดค่า รอสักครู่");
    return;
  }

  const updates: Record<string, unknown> = {};

  // Auto-unlock — บันทึกเฉพาะผู้มีสิทธิ์ settings_auto_unlock
  if (can("settings_auto_unlock")) {
    const val = parseInt(settingsInput.value, 10);
    if (val < 5 || val > 300) {
      showToast("ค่าต้องอยู่ระหว่าง 5-300 วินาที");
      return;
    }
    updates.autoUnlockSeconds = val;
  }

  // Feature toggles — บันทึกเฉพาะ feature ที่ (1) super admin ไม่ล็อก (disabled
  // จาก featurePermissions) และ (2) member มีสิทธิ์ settings_toggle_* ของ feature นั้น
  {
    const toggles: [keyof FeaturePermissions, HTMLInputElement, PermissionKey][] = [
      ["poker", featurePoker, "settings_toggle_poker"],
      ["chat", featureChat, "settings_toggle_chat"],
      ["react", featureReact, "settings_toggle_reaction"],
      ["sound", featureSound, "settings_toggle_sound"],
      ["wheel", featureWheel, "settings_toggle_wheel"],
      ["speakerRotate", featureSpeaker, "settings_toggle_speaker_rotation"],
      ["clickup", featureClickup, "settings_toggle_clickup"],
    ];
    const features: Record<string, boolean> = {};
    for (const [key, box, permKey] of toggles) {
      if (!box.disabled && can(permKey)) features[key] = box.checked;
    }
    if (Object.keys(features).length > 0) {
      updates["features"] = features;
    }
  }

  try {
    await update(ref(db, `rooms/${state.currentRoom}`), updates);
  } catch (err) {
    // เขียนไม่สำเร็จ → ค้าง modal ไว้ให้แก้/ลองใหม่ + แจ้ง (เดิม modal ปิดเหมือนสำเร็จ)
    console.error("[ui] save settings failed:", err);
    showToast(`❌ บันทึกการตั้งค่าไม่สำเร็จ: ${(err as Error).message}`);
    return;
  }
  settingsModal.classList.remove("active");
  showToast("Settings saved");
}

/** Show/hide UI based on feature flags — toggles classes on AND off */
export function applyFeatureFlags(): void {
  // Poker
  const votingStatus = document.querySelector(".voting-status");
  const votingSection = document.querySelector(".voting-section");
  const adminControls = document.querySelector(".admin-controls");
  votingStatus?.classList.toggle("hidden", !FEATURES.poker);
  votingSection?.classList.toggle("hidden", !FEATURES.poker);
  adminControls?.classList.toggle("hidden", !FEATURES.poker);

  // Chat — feature ของห้อง (super admin) + สิทธิ์รายสมาชิก chat_read (UI restriction)
  const chatAllowed = FEATURES.chat && can("chat_read");
  btnBarChat.classList.toggle("hidden", !chatAllowed);
  if (!chatAllowed) {
    forceCloseChat(); // Reset chatOpen boolean + close panel
  }

  // React
  const reactAllowed = FEATURES.react && can("reaction_live");
  btnBarReact.classList.toggle("hidden", !reactAllowed);
  reactPickerBar.classList.add("hidden");
  const floatingEl = document.getElementById("floating-reactions");
  floatingEl?.classList.toggle("hidden", !reactAllowed && !FEATURES.sound);

  // Sound
  btnBarSound.classList.toggle("hidden", !FEATURES.sound || !can("sound_send"));
  soundPickerBar.classList.add("hidden");

  // Wheel
  btnWheel.classList.toggle("hidden", !FEATURES.wheel);
  if (!FEATURES.wheel) forceCloseWheel();

  // Bottom bar — hide entirely if all features off
  const bottomBar = document.getElementById("bottom-bar");
  const anyFeature = chatAllowed || reactAllowed || (FEATURES.sound && can("sound_send")) || FEATURES.wheel;
  bottomBar?.classList.toggle("hidden", !anyFeature);

  // Delete room button — ผู้มีสิทธิ์ room_delete
  const deleteWrapper = document.getElementById("delete-room-wrapper");
  if (deleteWrapper) deleteWrapper.style.display = can("room_delete") ? "" : "none";
  // Clear speaker-counts button — ผู้มีสิทธิ์ + rotation เปิดอยู่
  const speakerClearWrapper = document.getElementById("speaker-clear-wrapper");
  if (speakerClearWrapper) speakerClearWrapper.style.display = (can("speaker_clear_counts") && FEATURES.speakerRotate) ? "" : "none";
}

export async function openDbReport(): Promise<void> {
  const container = document.getElementById("db-report-inline");
  if (!container) return;

  try {
    const [roomsSnap, settingsSnap] = await Promise.all([
      get(ref(db, "rooms")),
      get(ref(db, "settings")),
    ]);

    let totalRooms = 0;
    let totalUsers = 0;
    let onlineUsers = 0;
    let totalMessages = 0;

    const roomsData = roomsSnap.exists() ? roomsSnap.val() as Record<string, any> : {};

    for (const [, room] of Object.entries(roomsData)) {
      totalRooms++;
      if (room.users) {
        const users = Object.values(room.users) as User[];
        totalUsers += users.length;
        onlineUsers += users.filter(u => u.online !== false).length;
      }
      if (room.messages) {
        totalMessages += Object.keys(room.messages).length;
      }
    }

    // Estimate data size
    const roomsJson = JSON.stringify(roomsData);
    const settingsJson = settingsSnap.exists() ? JSON.stringify(settingsSnap.val()) : "{}";
    const totalSizeBytes = new Blob([roomsJson + settingsJson]).size;
    const sizeKB = (totalSizeBytes / 1024).toFixed(1);
    const sizeMB = (totalSizeBytes / (1024 * 1024)).toFixed(3);

    // Spark plan: 1 GB stored data limit
    const limitMB = 1024;
    const percentUsed = ((totalSizeBytes / (limitMB * 1024 * 1024)) * 100).toFixed(4);

    container.innerHTML = `
      <div class="report-row"><span>📦 ห้องทั้งหมด</span><span class="report-value">${totalRooms} ห้อง</span></div>
      <div class="report-row"><span>👥 ผู้ใช้ทั้งหมด</span><span class="report-value">${totalUsers} คน <small>(${onlineUsers} online)</small></span></div>
      <div class="report-row"><span>💬 ข้อความแชท</span><span class="report-value">${totalMessages} ข้อความ</span></div>
      <div class="report-divider"></div>
      <div class="report-row"><span>💾 ขนาดข้อมูล</span><span class="report-value">${sizeMB} MB (${sizeKB} KB)</span></div>
      <div class="report-row"><span>📊 ใช้จาก 1 GB <small>(Spark plan)</small></span><span class="report-value">${percentUsed}%</span></div>
      <div class="report-bar"><div class="report-bar-fill" style="width:${Math.max(0.5, parseFloat(percentUsed))}%"></div></div>
      <div class="report-divider"></div>
      <a href="https://console.firebase.google.com/project/_/usage" target="_blank" class="settings-link">📋 ดู Monthly Usage ที่ Firebase Console</a>
    `;
  } catch (err) {
    container.innerHTML = `<small style="color:var(--danger)">❌ โหลดข้อมูลไม่สำเร็จ</small>`;
    console.error("[DB Report] Error:", err);
  }
}

export function showNotVotedModal(names: string): void {
  // Remove any existing not-voted modal
  const existing = document.getElementById("not-voted-modal");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = "not-voted-modal";
  overlay.className = "modal-overlay active";

  const content = document.createElement("div");
  content.className = "modal-content";

  const header = document.createElement("div");
  header.className = "modal-header";
  const h2 = document.createElement("h2");
  h2.textContent = "รอคนกด point";
  header.appendChild(h2);

  const body = document.createElement("div");
  body.className = "modal-body";
  const p = document.createElement("p");
  p.className = "not-voted-text";
  p.appendChild(document.createTextNode("เชิญ "));
  const strong = document.createElement("strong");
  strong.textContent = names;
  p.appendChild(strong);
  p.appendChild(document.createTextNode(" กด point ด้วย"));
  body.appendChild(p);

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn btn-primary";
  closeBtn.style.width = "100%";
  closeBtn.textContent = "ปิด";
  closeBtn.addEventListener("click", () => overlay.remove());

  content.appendChild(header);
  content.appendChild(body);
  content.appendChild(closeBtn);
  overlay.appendChild(content);

  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });

  document.getElementById("app")!.appendChild(overlay);
}

/**
 * Reusable confirm / warning modal — two buttons (confirm + cancel).
 * Set `danger: true` (or use showWarningModal) for destructive actions: red confirm
 * button, ⚠️ in the header, and the cancel button is focused first to avoid accidents.
 * Closes on overlay click or Escape. <button>s handle Enter/Space natively.
 */
export function showConfirmModal(opts: ConfirmModalOptions): void {
  const {
    title,
    message,
    confirmText = "ยืนยัน",
    cancelText = "ยกเลิก",
    danger = false,
    onConfirm,
  } = opts;

  // Never stack modals — remove any existing confirm modal first
  const existing = document.getElementById("confirm-modal");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = "confirm-modal";
  overlay.className = "modal-overlay active" + (danger ? " modal-danger" : "");

  const content = document.createElement("div");
  content.className = "modal-content confirm-modal-content";

  const header = document.createElement("div");
  header.className = "modal-header";
  const h2 = document.createElement("h2");
  h2.textContent = (danger ? "⚠️ " : "") + title;
  header.appendChild(h2);

  const body = document.createElement("div");
  body.className = "modal-body";
  const p = document.createElement("p");
  p.className = "confirm-modal-text";
  p.style.whiteSpace = "pre-line"; // honor newlines in message
  p.textContent = message;
  body.appendChild(p);

  const actions = document.createElement("div");
  actions.className = "confirm-modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-confirm-cancel";
  cancelBtn.textContent = cancelText;

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "btn " + (danger ? "btn-confirm-danger" : "btn-primary");
  confirmBtn.textContent = confirmText;

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);

  content.appendChild(header);
  content.appendChild(body);
  content.appendChild(actions);
  overlay.appendChild(content);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  const close = () => {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  };
  const finish = () => {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
    // onConfirm อาจเป็น async (ลบห้อง/kick/ล้างข้อมูล) — ต้องจับ error ไม่งั้น
    // modal ปิดไปแล้วราวกับสำเร็จ แต่จริง ๆ การเขียน Firebase พังเงียบ ๆ
    Promise.resolve(onConfirm?.()).catch((err) => {
      console.error("[confirm] onConfirm failed:", err);
      showToast(`❌ ทำรายการไม่สำเร็จ: ${(err as Error).message}`);
    });
  };

  cancelBtn.addEventListener("click", close);
  confirmBtn.addEventListener("click", finish);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener("keydown", onKey);

  const mount = document.getElementById("app") || document.body;
  mount.appendChild(overlay);

  // Focus the safer button first: cancel for destructive actions, confirm otherwise
  (danger ? cancelBtn : confirmBtn).focus();
}

/** Warning modal — destructive variant of showConfirmModal (red, ⚠️ header). */
export function showWarningModal(opts: Omit<ConfirmModalOptions, "danger">): void {
  showConfirmModal({ ...opts, danger: true });
}

/** แจ้งกลางจอว่ากำลังปลุก backend (Render cold start) — ค้างไว้ 4 วิ หรือคลิกปิด
 *  เรียกเมื่อ action ใช้เวลาเกินปกติ (armWakeNotice ใน clickup.ts) */
export function showWakeNotice(action: string): void {
  document.getElementById("wake-notice")?.remove();

  const overlay = document.createElement("div");
  overlay.id = "wake-notice";
  overlay.className = "modal-overlay active wake-notice";

  const content = document.createElement("div");
  content.className = "wake-notice-content";
  const icon = document.createElement("div");
  icon.className = "wake-notice-icon";
  icon.textContent = "⏳";
  const title = document.createElement("div");
  title.className = "wake-notice-title";
  title.textContent = action ? `กำลังปลุกระบบ — ${action}` : "กำลังปลุกระบบ";
  const sub = document.createElement("div");
  sub.className = "wake-notice-sub";
  sub.textContent = "อาจใช้เวลาประมาณ 1 นาที ไม่ต้องกดซ้ำ";
  content.append(icon, title, sub);

  overlay.appendChild(content);
  overlay.addEventListener("click", () => overlay.remove());
  (document.getElementById("app") || document.body).appendChild(overlay);
  window.setTimeout(() => overlay.remove(), 4000);
}

/** Splash กลางจอหลังบันทึกลง ClickUp สำเร็จ — โชว์ชื่อ custom field จริง + ค่า
 *  พร้อมพลุในกล่อง · ปิดเองใน 3 วิ หรือคลิกพื้นที่ไหนก็ได้ */
export function showSaveSplash(
  lines: { label: string; value: string }[],
  title = "✅ บันทึกลง ClickUp แล้ว"
): void {
  const existing = document.getElementById("save-splash");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = "save-splash";
  overlay.className = "modal-overlay active save-splash";

  const content = document.createElement("div");
  content.className = "modal-content save-splash-content";

  const h2 = document.createElement("h2");
  h2.className = "save-splash-title";
  h2.textContent = title;
  content.appendChild(h2);

  for (const { label, value } of lines) {
    const row = document.createElement("div");
    row.className = "save-splash-line";
    const name = document.createElement("span");
    name.textContent = label;
    const val = document.createElement("strong");
    val.textContent = value;
    row.append(name, val);
    content.appendChild(row);
  }

  overlay.appendChild(content);
  overlay.addEventListener("click", () => overlay.remove());
  const mount = document.getElementById("app") || document.body;
  mount.appendChild(overlay);

  // พลุ 2 จังหวะ — ตอนเปิดกล่องและตามหลังอีกนิด
  spawnFirework(content);
  window.setTimeout(() => {
    if (overlay.isConnected) spawnFirework(content);
  }, 450);
  window.setTimeout(() => overlay.remove(), 3000);
}

export function spawnFirework(container: HTMLElement): void {
  const rect = container.getBoundingClientRect();
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const colors = ["#00d4ff", "#a855f7", "#ec4899", "#f59e0b", "#22c55e"];

  for (let i = 0; i < 24; i++) {
    const p = document.createElement("div");
    p.className = "firework-particle";
    const angle = (Math.PI * 2 * i) / 24 + (Math.random() - 0.5) * 0.3;
    const dist = 40 + Math.random() * 60;
    const dx = Math.cos(angle) * dist;
    const dy = Math.sin(angle) * dist - Math.abs(Math.sin(angle)) * 30;
    p.style.setProperty("--dx", `${dx}px`);
    p.style.setProperty("--dy", `${dy}px`);
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.background = colors[i % colors.length];
    container.appendChild(p);
    p.addEventListener("animationend", () => p.remove());
  }
}
