import {
  usernameInput,
  roomSelect,
  roleSelect,
  realnameGroup,
  realnameSelect,
  btnJoinRoom,
  btnLeave,
  btnToggleTheme,
  btnSettings,
  btnSettingsClose,
  btnSettingsSave,
  settingsInput,
  settingsModal,
  btnReveal,
  btnReset,
  btnSaveClickup,
  btnClickupResolve,
  btnClickupClear,
  btnGroomModePre,
  btnGroomModeGroom,
  btnTaskHistory,
  noNeedTaskCheckbox,
  noNeedTestCheckbox,
  noNeedDevCheckbox,
  noNeedUxCheckbox,
  hotFixCheckbox,
  clickupUrlInput,
  btnDeleteRoom,
  btnClearSpeakerCounts,
  btnBarChat,
  btnChatClose,
  btnChatSend,
  chatInput,
  btnEmoji,
  btnCancelReply,
  btnBarReact,
  reactPickerBar,
  chatMessages,
  emojiPicker,
  roomBanner,
  roomBannerImg,
  btnBarSound,
  soundPickerBar,
  muteOthersSound,
  btnShortcutToggle,
  shortcutContent,
  shortcutEnabledToggle,
  btnWheel,
  btnWheelClose,
  btnWheelSpin,
  btnWheelShuffle,
  btnWheelReset,
  btnWheelClear,
  btnWheelAdd,
  wheelAddInput,
  adminRoomOption,
  adminRoleOption,
  cleanupTimeInput,
} from "./dom";
import { loadTheme, toggleTheme, loadUsername, fillPokerCardsForm, refreshPokerSaveButton, openSettings, closeSettings, saveSettings, showToast, spawnFirework, applyFeatureFlags, openDbReport, showWarningModal, showConfirmModal } from "./ui";
import { checkVersion, initAuth, autoRejoinFromUrl } from "./auth";
import { handleJoinRoom, handleLeave, handleDeleteRoom, handleClearAllRooms, checkUrlRoom, setupBeforeUnload, startCleanupScheduler, listenForceRefresh, writeForceRefreshVersion } from "./room";
import { db, ref, update } from "./firebase";
import type { CardDef } from "./types";
import { renderCards, initPokerCardsListener, handleReveal, handleReset, handleClearSpeakerCounts, refreshSaveButtonState } from "./voting";
import { toggleChat, sendChatMessage, handleChatTyping, toggleEmojiPicker, insertEmoji, setReply, cancelReply, handleEmojiPickerOutsideClick } from "./chat";
import { toggleReactPicker, sendLiveReaction, toggleMessageReaction, showQuickReactions, closeQuickPopup, handleReactPickerOutsideClick, handleQuickPopupOutsideClick, animateFloatingEmoji } from "./reactions";
import { toggleSoundPicker, renderSoundPicker, handleSoundPickerOutsideClick, triggerSound, registerSoundShortcuts, renderSoundShortcutSlots, startKeyCapture, cancelKeyCapture, setShortcutSound, setShortcutsEnabled, clearShortcut } from "./sounds";
import { toggleWheel, handleSpin, handleShuffle, handleReset as handleWheelReset, handleClear, handleAddEntry } from "./wheel";
import { handleResolveClickUp, handleClearClickUpTask, handleSaveToClickUp, handleSetGroomMode, openTaskHistory, setNoNeedTask, handleNoNeedTestToggle, handleNoNeedDevToggle, handleNoNeedUxToggle, handleHotFixToggle } from "./clickup";
import { initInfoTips } from "./infoTips";
import { state } from "./state";
import { FEATURES } from "./config";
import { SUPER_ADMIN_NAME, DEFAULT_POKER_CARDS } from "./constants";
import { initQaTool, initQaStandalone, isQaStandaloneUrl } from "./qaTool";
import { initCouponUat, initCouponStandalone, isCouponStandaloneUrl } from "./couponUat";
import { initMembersListener, onMembersChanged, getAllMembers, getMemberIdByName } from "./members";
import {
  initCustomRoomsListener,
  initRoomLocksListener,
  initRoomOrderListener,
  onCustomRoomsChanged,
  onRoomOrderChanged,
  getCustomRooms,
  orderManagedRooms,
  isRealNameRoom,
  syncRoomSelect,
} from "./customRooms";
import { can } from "./permissions/session";
import type { MemberRole } from "./types";

/** เรียง option ใน dropdown หน้าแรกตามลำดับห้องที่ super admin ลากจัดไว้
 *  (settings/roomOrder) — placeholder อยู่บนสุด · option Admin อยู่ท้ายสุดเหมือนเดิม
 *  ห้องที่ยังไม่อยู่ในลำดับ (ห้องใหม่/ยังไม่เคยจัด) ต่อท้ายตามลำดับเดิม */
function reorderRoomSelectOptions(): void {
  const select = roomSelect;
  const prev = select.value;
  const placeholder = select.querySelector('option[value=""]');
  const adminOpt = select.querySelector("#admin-room-option");
  const rooms = Array.from(select.querySelectorAll("option")).filter(
    (o) => o !== placeholder && o !== adminOpt,
  );
  const ordered = orderManagedRooms(rooms.map((o) => ({ code: o.value, opt: o }))).map(
    (r) => r.opt,
  );
  // ประกอบใหม่: placeholder → ห้องตามลำดับ → Admin (ซ่อน)
  if (placeholder) select.appendChild(placeholder);
  for (const opt of ordered) select.appendChild(opt);
  if (adminOpt) select.appendChild(adminOpt);
  select.value = prev && [...select.options].some((o) => o.value === prev) ? prev : "";
}

/** Banner รูปประจำห้องที่หน้าแรก — แสดงตอนเลือกห้องใน dropdown (ห้องไม่อยู่ในลิสต์ = ไม่แสดง) */
const ROOM_BANNERS: Record<string, string> = {
  Kitsune: "/images/kitsune.webp",
  Raiju: "/images/Raiju.webp",
};

/** เติม dropdown "ชื่อสำหรับระบุตัวตนใน ClickUp" ตาม role ที่เลือก
 *  โชว์เฉพาะห้องที่ต้องใช้ชื่อจริง (REAL_NAME_ROOMS) และ role ≠ admin —
 *  TQM1/TQM2/Wheel/admin ไม่เห็นช่องนี้เลย (ลิสต์ชื่อกรองตาม role ที่เลือก)
 *  เรียกตอนเปลี่ยนห้อง/เปลี่ยน role และตอน member list อัปเดตจาก Firebase */
function refreshRealNameOptions(): void {
  // ห้องบังคับเลือกชื่อจริง = ห้อง poker เดิม (REAL_NAME_ROOMS) + ห้อง custom ที่ติ๊ก
  // requireMember (super admin เพิ่มเองได้ผ่านหน้าเว็บ)
  if (!isRealNameRoom(roomSelect.value) || roleSelect.value === "admin") {
    realnameGroup.style.display = "none";
    return;
  }
  realnameGroup.style.display = "";
  const role = roleSelect.value as MemberRole;
  // [id, member] เรียงตามชื่อ a-z — value = memberId (push key), label = ชื่อเหมือนเดิม
  // ⚠️ value เป็น id ไม่ใช่ชื่อ: ใช้อ้างอิง permission profile — คนที่ถูกลบแล้ว
  // เพิ่มชื่อเดิมใหม่ (id ใหม่) จะไม่ได้สิทธิ์ของคนเก่า
  const entries = getAllMembers()
    .filter(([, m]) => m.role === role)
    .sort(([, a], [, b]) => a.name.localeCompare(b.name, "th"));
  const ids = entries.map(([id]) => id);
  const prev = realnameSelect.value; // id ที่เลือกไว้ (คงไว้เมื่อ member sync ใหม่)
  const savedName = localStorage.getItem("scrum-poker-realname") ?? "";
  const savedId =
    localStorage.getItem("scrum-poker-memberid") ||
    (savedName ? getMemberIdByName(savedName, role) ?? "" : "");
  realnameSelect.innerHTML = "";
  realnameSelect.add(
    new Option(entries.length === 0 ? "-- ยังไม่มีชื่อใน role นี้ --" : "-- เลือกชื่อ --", ""),
  );
  for (const [id, m] of entries) realnameSelect.add(new Option(m.name, id));
  // คงการเลือกไว้: ตอน member sync ใหม่ (ไม่เคลียร์ที่ผู้ใช้เลือกไว้)
  // fallback ที่เคย save ไว้ตอน join รอบก่อน (เช่น refresh กลางเซสชัน)
  if (prev && ids.includes(prev)) realnameSelect.value = prev;
  else if (savedId && ids.includes(savedId)) realnameSelect.value = savedId;
}

function init(): void {
  // Standalone QA Tool page (?qa=1) — no login, no Firebase, no room join.
  // All other entry points keep the original auth/room logic untouched.
  if (isQaStandaloneUrl()) {
    loadTheme();
    initQaTool();
    initQaStandalone();
    return;
  }
  // Standalone Coupon UAT page (?coupon=1) — same pattern as QA Tool
  if (isCouponStandaloneUrl()) {
    loadTheme();
    initCouponUat();
    initCouponStandalone();
    return;
  }
  checkVersion();
  loadUsername();
  loadTheme();
  // Member list (ชื่อจริง) — ฟังจาก Firebase แล้วเติม dropdown หน้าแรกตาม role
  initMembersListener();
  onMembersChanged(refreshRealNameOptions);
  // Custom rooms (ห้องที่ super admin เพิ่มเอง) — เติมใน dropdown หน้าแรกแบบ real-time
  initCustomRoomsListener();
  // สถานะล็อคห้อง (settings/roomLocks) — ใช้กันตอน join + แสดงใน back-office
  initRoomLocksListener();
  // ลำดับห้อง (settings/roomOrder — ลากสลับใน back-office) — เรียง dropdown หน้าแรกตาม
  initRoomOrderListener();
  onCustomRoomsChanged(() => {
    syncRoomSelect(roomSelect, getCustomRooms());
    reorderRoomSelectOptions();
    refreshRealNameOptions(); // ห้องใหม่อาจเป็นแบบบังคับเลือกชื่อ
  });
  onRoomOrderChanged(() => {
    reorderRoomSelectOptions();
  });
  syncRoomSelect(roomSelect, getCustomRooms()); // cache ทันทีตอนโหลด (ก่อน snapshot มา)
  reorderRoomSelectOptions();
  // Show admin room/role options if saved username is super admin
  if (usernameInput.value.trim() === SUPER_ADMIN_NAME) {
    adminRoomOption.style.display = "";
    adminRoleOption.style.display = "";
  }
  if (FEATURES.poker) {
    renderCards();
    initPokerCardsListener();
  }
  if (FEATURES.sound) renderSoundPicker();
  initQaTool(); // bind QA tool buttons once (shown via the admin-room QA tab)
  initCouponUat(); // bind Coupon UAT page once (shown via the admin-room Coupon tab)
  bindEvents();
  applyFeatureFlags();
  registerSoundShortcuts();
  checkUrlRoom();
  refreshRealNameOptions(); // หลัง checkUrlRoom เพราะ ?room= กำหนดห้องให้ก่อนว่าจะโชว์ช่องชื่อจริงไหม
  btnJoinRoom.disabled = true;
  btnJoinRoom.textContent = "กำลังเชื่อมต่อ...";
  initAuth().then(() => {
    btnJoinRoom.disabled = false;
    btnJoinRoom.textContent = "เข้าร่วมห้อง";
    writeForceRefreshVersion();
    autoRejoinFromUrl();
  });
  startCleanupScheduler();
  listenForceRefresh();
}

function bindEvents(): void {
  btnJoinRoom.addEventListener("click", handleJoinRoom);
  // เลือกห้อง/role ก่อน → โชว์+กรอง dropdown ชื่อจริงตามที่เลือก
  roomSelect.addEventListener("change", refreshRealNameOptions);
  roleSelect.addEventListener("change", refreshRealNameOptions);
  btnLeave.addEventListener("click", () => {
    showConfirmModal({
      title: "ออกจากห้อง?",
      message: "คุณจะออกจากห้องนี้ (สามารถเข้าร่วมใหม่ได้)",
      confirmText: "ออกจากห้อง",
      onConfirm: handleLeave,
    });
  });
  btnToggleTheme.addEventListener("click", toggleTheme);

  btnSettings.addEventListener("click", openSettings);
  btnSettingsClose.addEventListener("click", () => { cancelKeyCapture(); closeSettings(); });
  btnSettingsSave.addEventListener("click", saveSettings);
  settingsInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") btnSettingsSave.click();
  });
  // ปิด settings modal ด้วย Esc เท่านั้น (เอา backdrop-click-to-close ออกแล้ว
  // — กัน PO คลิกโดนพื้นหลังตอนกำลังจะแก้แล้ว modal ปิดตัวเอง)
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !settingsModal.classList.contains("active")) return;
    const ae = document.activeElement;
    // ถ้า focus อยู่นอก settings (เช่น confirm/warning modal เปิดทับอยู่) → ให้ modal นั้นจัดการ Esc เอง
    if (ae && ae !== document.body && !settingsModal.contains(ae)) return;
    cancelKeyCapture();
    closeSettings();
  });

  // Sound shortcut section: collapsible (collapsed by default) + key capture + sound select
  btnShortcutToggle.addEventListener("click", () => {
    const isOpen = !shortcutContent.classList.contains("hidden");
    if (isOpen) {
      shortcutContent.classList.add("hidden");
      btnShortcutToggle.classList.remove("open");
      cancelKeyCapture();
    } else {
      shortcutContent.classList.remove("hidden");
      btnShortcutToggle.classList.add("open");
      renderSoundShortcutSlots();
    }
  });
  shortcutContent.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const keyBtn = t.closest(".btn-shortcut-key") as HTMLElement | null;
    if (keyBtn) {
      const slot = Number(keyBtn.dataset.slot);
      if (!Number.isNaN(slot)) startKeyCapture(slot, () => showToast("⌨️ ปุ่มนี้ถูกใช้กับช่องอื่นแล้ว"));
      return;
    }
    const clearBtn = t.closest(".btn-shortcut-clear") as HTMLElement | null;
    if (clearBtn) {
      const slot = Number(clearBtn.dataset.slot);
      if (!Number.isNaN(slot)) clearShortcut(slot);
    }
  });
  shortcutContent.addEventListener("change", (e) => {
    const sel = e.target as HTMLElement;
    if (sel.classList.contains("select-shortcut-sound")) {
      const slot = Number((sel as HTMLSelectElement).dataset.slot);
      if (!Number.isNaN(slot)) setShortcutSound(slot, (sel as HTMLSelectElement).value);
    }
  });

  // DB Report collapsible toggle
  document.getElementById("btn-db-report-toggle")!.addEventListener("click", () => {
    const toggle = document.getElementById("btn-db-report-toggle")!;
    const content = document.getElementById("db-report-collapsible")!;
    const isOpen = !content.classList.contains("hidden");
    if (isOpen) {
      content.classList.add("hidden");
      toggle.classList.remove("open");
    } else {
      content.classList.remove("hidden");
      toggle.classList.add("open");
      openDbReport();
    }
  });

  // Wheel panel
  btnWheel.addEventListener("click", toggleWheel);
  btnWheelClose.addEventListener("click", () => toggleWheel());
  btnWheelSpin.addEventListener("click", handleSpin);
  btnWheelShuffle.addEventListener("click", handleShuffle);
  btnWheelReset.addEventListener("click", handleWheelReset);
  btnWheelClear.addEventListener("click", handleClear);
  btnWheelAdd.addEventListener("click", handleAddEntry);
  wheelAddInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") handleAddEntry();
  });

  // Sync aria-checked on toggle switches
  document.querySelectorAll<HTMLInputElement>('.toggle-label input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener("change", () => {
      const sw = cb.nextElementSibling;
      if (sw) sw.setAttribute("aria-checked", String(cb.checked));
    });
  });

  // Mute others' sounds toggle (saves immediately to localStorage)
  muteOthersSound.addEventListener("change", () => {
    localStorage.setItem("scrum-poker-mute-others", String(muteOthersSound.checked));
  });

  // Master on/off for ALL sound shortcuts (saves immediately to localStorage)
  shortcutEnabledToggle.addEventListener("change", () => {
    setShortcutsEnabled(shortcutEnabledToggle.checked);
  });

  btnReveal.addEventListener("click", handleReveal);
  btnReset.addEventListener("click", handleReset);
  btnClickupResolve.addEventListener("click", handleResolveClickUp);
  btnClickupClear.addEventListener("click", handleClearClickUpTask);
  btnSaveClickup.addEventListener("click", handleSaveToClickUp);
  btnGroomModePre.addEventListener("click", () => handleSetGroomMode("pre"));
  btnGroomModeGroom.addEventListener("click", () => handleSetGroomMode("groom"));
  btnTaskHistory.addEventListener("click", () => void openTaskHistory());
  // req 13 — No Need Task: ซ่อนแถบเตือนให้ดึง task ทันที (sync ทั้งห้องใน setNoNeedTask)
  noNeedTaskCheckbox.addEventListener("change", () => setNoNeedTask(noNeedTaskCheckbox.checked));
  // req 14 — No Need Test: sync ทั้งห้อง + เคลียร์ point QA ทันทีที่ติ๊ก
  // (state.noNeedTest ตั้ง optimistic ก่อนเพื่อให้ปุ่มบันทึก/label เปลี่ยนทันทีไม่รอ tick)
  noNeedTestCheckbox.addEventListener("change", () => {
    state.noNeedTest = noNeedTestCheckbox.checked;
    refreshSaveButtonState();
    void handleNoNeedTestToggle(noNeedTestCheckbox.checked);
  });
  // No Need Dev — เหมือน No Need Test แต่ฝั่ง Dev (บันทึก ClickUp ไม่ติด tag)
  noNeedDevCheckbox.addEventListener("change", () => {
    state.noNeedDev = noNeedDevCheckbox.checked;
    refreshSaveButtonState();
    void handleNoNeedDevToggle(noNeedDevCheckbox.checked);
  });
  // No Need UX/UI — เหมือน No Need Dev แต่ฝั่ง UX/UI (ไม่มีผลกับการบันทึก ClickUp)
  noNeedUxCheckbox.addEventListener("change", () => {
    state.noNeedUx = noNeedUxCheckbox.checked;
    void handleNoNeedUxToggle(noNeedUxCheckbox.checked);
  });
  // Hot Fix — sync ทั้งห้อง (ตอนบันทึกจะติด tag "hot fix" บนการ์ด)
  hotFixCheckbox.addEventListener("change", () => {
    state.hotFix = hotFixCheckbox.checked;
    void handleHotFixToggle(hotFixCheckbox.checked);
  });
  // req 19 — ไอคอน ⓘ tooltip ข้าง checkbox ทั้งสอง (hover/แตะ/keyboard)
  initInfoTips();
  clickupUrlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleResolveClickUp();
  });
  btnDeleteRoom.addEventListener("click", () => {
    showWarningModal({
      title: "ล้างห้องนี้?",
      message: "ทุกคนจะถูกให้ออกจากห้องทันที และข้อมูลทั้งหมด (แชท/โหวต) จะถูกล้างให้ว่าง",
      confirmText: "ล้างห้อง",
      onConfirm: handleDeleteRoom,
    });
  });
  btnClearSpeakerCounts.addEventListener("click", () => {
    showConfirmModal({
      title: "ล้างตัวนับพูด?",
      message: "จะรีเซ็ตจำนวนครั้งที่สุ่มพูดของทุกคนกลับเป็น 0 (เริ่มรอบใหม่)",
      confirmText: "ล้าง",
      onConfirm: handleClearSpeakerCounts,
    });
  });
  document.getElementById("btn-clear-all")?.addEventListener("click", () => {
    showWarningModal({
      title: "ล้างข้อมูลทุกห้อง?",
      message:
        "ทุกคนในทุกห้องจะถูกเตะออกทันที\n• ข้อความแชททั้งหมดจะถูกลบ\n• คะแนนโหวตจะถูกรีเซ็ต",
      confirmText: "ล้างทุกห้อง",
      onConfirm: handleClearAllRooms,
    });
  });

  // Super admin: save cleanup time
  document.getElementById("btn-super-admin-save-cleanup")?.addEventListener("click", async () => {
    const cleanupTime = cleanupTimeInput.value;
    if (cleanupTime) {
      try {
        await update(ref(db, `settings`), { cleanupTime });
      } catch (err) {
        console.error("[admin] save cleanup time failed:", err);
        showToast(`❌ บันทึกไม่สำเร็จ: ${(err as Error).message}`);
        return;
      }
      closeSettings();
      showToast("💾 บันทึกเวลาเคลียร์ข้อมูลแล้ว");
    }
  });

  // Super admin: poker card point inputs — limit to 1 decimal + normalize ".5" → "0.5"
  document.querySelectorAll<HTMLInputElement>("#poker-cards-config .pc-point").forEach((input) => {
    input.addEventListener("input", () => {
      let v = input.value;
      const m = v.match(/^\d*\.?\d{0,1}/);
      if (m && m[0] !== v) v = m[0];
      v = v.replace(/^\./, "0.");
      if (input.value !== v) input.value = v;
    });
  });

  // Super admin: save poker cards config (global — applies to all rooms)
  document.getElementById("btn-super-admin-save-cards")?.addEventListener("click", async () => {
    const container = document.getElementById("poker-cards-config");
    if (!container) return;
    const slots = Array.from(container.querySelectorAll<HTMLElement>(".pc-slot"));
    const cards: CardDef[] = [];
    let filled = 0;
    for (const slot of slots) {
      const pointInput = slot.querySelector<HTMLInputElement>(".pc-point");
      const descInput = slot.querySelector<HTMLInputElement>(".pc-desc");
      const value = (pointInput?.value ?? "").trim();
      if (value) {
        // positive number, ≤ 1 decimal — accept both "0.5" and ".5"
        if (!/^(\d+\.?\d{0,1}|\.\d{1})$/.test(value)) {
          showToast(`❌ "${value}" ไม่ใช่ตัวเลข (ทศนิยมไม่เกิน 1 ตำแหน่ง)`);
          return;
        }
        filled++;
      }
      // Keep empty slots in the array so the 2×5 grid positions (rows) are
      // preserved on render — an empty point hides that card but keeps its slot.
      // Canonicalize numeric form: "5." → "5", "007" → "7", ".5" → "0.5".
      const canonical = value ? String(parseFloat(value)) : "";
      cards.push({ value: canonical, label: (descInput?.value ?? "").trim() });
    }
    const customToggle = document.getElementById("poker-custom-enabled") as HTMLInputElement | null;
    const customOn = !!customToggle?.checked;
    // Rule: never allow saving a fully-empty config (no points AND custom off) —
    // it would wipe the live cards. The custom card counts as a usable card, so a
    // custom-only config is allowed.
    if (filled === 0 && !customOn) {
      showToast("❌ ต้องกรอก point อย่างน้อย 1 ช่อง หรือเปิดการ์ด Custom — ห้ามลบทุกอย่าง");
      return;
    }
    // คำอธิบายใต้การ์ด Custom (ว่าง = ใช้ default "Custom (Enter)" ฝั่ง render)
    const customDescInput = document.getElementById("poker-custom-desc") as HTMLInputElement | null;
    const customDesc = customDescInput ? customDescInput.value.trim() : "";
    try {
      await update(ref(db, "settings"), {
        pokerCards: cards,
        pokerCustomCard: customOn,
        pokerCustomCardDesc: customDesc,
      });
    } catch (err) {
      console.error("[admin] save poker cards failed:", err);
      showToast(`❌ บันทึกการ์ดไม่สำเร็จ: ${(err as Error).message}`);
      return;
    }
    closeSettings();
    showToast(`💾 บันทึกการ์ด Poker แล้ว (${filled} ใบ)`);
  });

  // Super admin: preview the default card grid in the form (commit via save).
  document.getElementById("btn-super-admin-reset-cards")?.addEventListener("click", () => {
    fillPokerCardsForm(DEFAULT_POKER_CARDS);
    refreshPokerSaveButton();
    showToast("ดึงค่า default แล้ว — กดบันทึกเพื่อใช้งาน");
  });

  // Live-toggle the poker save button: enabled when ≥1 point OR the custom card is on.
  document.getElementById("poker-cards-config")?.addEventListener("input", refreshPokerSaveButton);
  document.getElementById("poker-custom-enabled")?.addEventListener("change", refreshPokerSaveButton);

  // Chat events
  btnBarChat.addEventListener("click", toggleChat);
  btnChatClose.addEventListener("click", () => toggleChat());
  btnChatSend.addEventListener("click", sendChatMessage);
  chatInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });
  chatInput.addEventListener("input", handleChatTyping);
  btnEmoji.addEventListener("click", toggleEmojiPicker);
  btnCancelReply.addEventListener("click", cancelReply);
  emojiPicker.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("emoji-item")) {
      insertEmoji(target.dataset.emoji!);
    }
  });

  // React bar — feature ของห้อง + สิทธิ์รายสมาชิก (reaction_live)
  btnBarReact.addEventListener("click", () => { if (FEATURES.react && can("reaction_live")) toggleReactPicker(); });
  reactPickerBar.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("emoji-item") && FEATURES.react && can("reaction_live")) {
      const emoji = target.dataset.emoji!;
      // Show floating emoji locally immediately (don't wait for Firebase)
      if (state.currentUser) animateFloatingEmoji(emoji, state.currentUser.name);
      sendLiveReaction(emoji);
      reactPickerBar.classList.add("hidden");
    }
  });

  // Sound bar — feature ของห้อง + สิทธิ์รายสมาชิก (sound_send)
  btnBarSound.addEventListener("click", () => { if (FEATURES.sound && can("sound_send")) toggleSoundPicker(); });
  soundPickerBar.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest(".sound-item") as HTMLElement;
    if (target && FEATURES.sound && can("sound_send")) {
      // Play locally immediately (this click is the gesture that unlocks audio) +
      // broadcast to the room + floating emoji (triggerSound does all three)
      triggerSound(target.dataset.file!);
      soundPickerBar.classList.add("hidden");
    }
  });

  // Chat message delegation
  chatMessages.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("btn-reply")) {
      const msgEl = target.closest(".chat-msg") as HTMLElement;
      if (msgEl?.dataset.msgId) setReply(msgEl.dataset.msgId);
      return;
    }
    if (target.classList.contains("btn-react-msg")) {
      const msgEl = target.closest(".chat-msg") as HTMLElement;
      if (msgEl?.dataset.msgId) showQuickReactions(msgEl.dataset.msgId);
      return;
    }
    if (target.classList.contains("quick-react-item")) {
      const emoji = target.dataset.emoji!;
      const msgId = target.dataset.msgId!;
      toggleMessageReaction(msgId, emoji);
      closeQuickPopup();
      return;
    }
    if (target.closest(".reaction-badge")) {
      const badge = target.closest(".reaction-badge") as HTMLElement;
      const emoji = badge.dataset.emoji!;
      const msgId = badge.dataset.msgId!;
      toggleMessageReaction(msgId, emoji);
      return;
    }
  });

  // Global click: close popups
  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    handleEmojiPickerOutsideClick(t);
    handleReactPickerOutsideClick(t);
    handleQuickPopupOutsideClick(t);
    handleSoundPickerOutsideClick(t);
  });

  // Landing page shortcuts
  usernameInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") roomSelect.focus();
  });

  // Show/hide admin room option based on username
  usernameInput.addEventListener("input", () => {
    // จำกัดชื่อไม่เกิน 20 ตัวอักษรจริงๆ — กัน paste/IME/autocomplete ที่ข้าม maxlength
    if (usernameInput.value.length > 20) {
      usernameInput.value = usernameInput.value.slice(0, 20);
    }
    const isAdmin = usernameInput.value.trim() === SUPER_ADMIN_NAME;
    adminRoomOption.style.display = isAdmin ? "" : "none";
    adminRoleOption.style.display = isAdmin ? "" : "none";
    // If admin was selected and username changed, reset selection
    if (!isAdmin && roomSelect.value === "admin") {
      roomSelect.value = "";
    }
    if (!isAdmin && roleSelect.value === "admin") {
      roleSelect.value = "po";
      refreshRealNameOptions(); // role ถูกรีเซ็ตแบบเขียนค่าตรงๆ — ไม่ fire change event
    }
  });

  roomSelect.addEventListener("change", () => {
    const banner = ROOM_BANNERS[roomSelect.value];
    if (banner) {
      roomBannerImg.src = banner;
      roomBannerImg.alt = roomSelect.value;
    }
    roomBanner.classList.toggle("hidden", !banner);
    if (banner) {
      spawnFirework(roomBanner);
      // เลื่อนหน้าลงมาโชว์ banner — รอรูปโหลดก่อน ไม่งั้นกล่องสูง 0px แล้ว scroll ไปผิดจุด
      const scrollToBanner = () => roomBanner.scrollIntoView({ behavior: "smooth", block: "center" });
      if (roomBannerImg.complete && roomBannerImg.naturalWidth > 0) scrollToBanner();
      else roomBannerImg.addEventListener("load", scrollToBanner, { once: true });
    }
  });

  setupBeforeUnload();
}

document.addEventListener("DOMContentLoaded", init);
