import { db, ref, set, get, update, serverTimestamp, onValue } from "./firebase";
import { state } from "./state";
import { can } from "./permissions/session";
import type { User, RoomData, Role, GroupedUsers, CardDef } from "./types";
import {
  cardsContainer,
  votingStatus,
  statusDot,
  statusText,
  btnReveal,
  btnReset,
  btnSaveClickup,
  colTeam,
  colDev,
  colQa,
  colUx,
  colHeaderPo,
  colHeaderDev,
  colHeaderQa,
  colHeaderUx,
  participantCount,
} from "./dom";
import { ADMIN_ROOM, DEFAULT_POKER_CARDS, JOIN_SOUND_FILE, LEAVE_SOUND_FILE } from "./constants";
import { AUTO_UNLOCK_SECONDS, FEATURES } from "./config";
import { escapeHtml, hasConfiguredCards, rangeFor, unanimousFor } from "./utils";
import { showToast, showNotVotedModal, showConfirmModal } from "./ui";
import { sendSystemMessage } from "./chat";
import { playSound } from "./sounds";
import { renderTaskBanner, isSaveInFlight, onSaveStateChange, updateTaskRequiredReminder } from "./clickup";
import { buildRoundResetUpdates, resetLocalVoteUi } from "./roomReset";

let unlockCountdownId: ReturnType<typeof setInterval> | null = null;
let countdownRemaining = 0;
/** revealTime ของรอบที่ countdown ปัจจุบันกำลังนับให้อยู่ — null = ยังไม่ได้ตั้ง timer */
let countdownRevealTime: number | null = null;
/** Current poker card set — defaults to the seed, updated live from
 *  `settings/pokerCards` by initPokerCardsListener(). Replaces the old hardcoded CARDS. */
let currentCards: CardDef[] = DEFAULT_POKER_CARDS;
/** Whether the super admin enabled the custom-input card (settings/pokerCustomCard).
 *  When true, renderCards appends a Custom card after the fixed cards. */
let customCardEnabled = false;
/** คำอธิบายใต้การ์ด Custom ที่ super admin ตั้งไว้ (settings/pokerCustomCardDesc)
 *  ว่าง = ใช้ข้อความ default "Custom (Enter)" */
let customCardDesc = "";
/** สถานะ disabled ล่าสุดของการ์ด (locked / รอ task / No Need Test ล็อค QA) —
 *  เก็บไว้ให้ renderCards ตอน re-render กลางคัน (super admin แก้ config การ์ด)
 *  ใส่ `.disabled` กลับได้ทันที ไม่ต้องรอ room tick ถัดไป */
let cardsDisabled = false;

/** Uids currently "in room" (record exists, not intentionally left) across updateUI
 *  ticks — used to detect join/leave and play in.mp3/out.mp3.
 *  null = no previous snapshot yet (initial load → seed without triggering, so we
 *  don't blast "in" for everyone already present when joining). */
let prevInRoomUids: Set<string> | null = null;

/** Anti-streak decay for speaker rotation — mirror WHEEL_WEIGHT_DECAY (wheel.ts).
 *  weight(uid) = DECAY^(speakerCounts[uid]) → คนที่เคยถูกสุ่มให้พูดจะมีโอกาสลดลง
 *  ใช้ตอน FEATURES.speakerRotate เปิดอยู่ (ปิด = uniform random ของเดิม) */
const SPEAKER_WEIGHT_DECAY = 0.7;

/** ผลต่าง (ms) ระหว่างเวลา server กับ client — serverTime = Date.now() + offset
 *  ใช้ sync เวลาคำนวณ countdown แก้ clock skew (เช่นเครื่อง client ช้า/เร็วกว่าจริง) */
let serverTimeOffset = 0;
onValue(ref(db, ".info/serverTimeOffset"), (snap) => {
  serverTimeOffset = (snap.val() as number) || 0;
});

/** เวลา server โดยประมาณ (ms) = เวลา client + offset */
function nowServerMs(): number {
  return Date.now() + serverTimeOffset;
}

/** คำนวณวินาทีที่เหลือก่อน auto-unlock จาก server timestamp */
function remainingSeconds(
  revealTime: number | null,
  autoUnlockSeconds: number
): number {
  if (revealTime == null) return -1; // ห้องเก่าไม่มี field → สั่ง unlock เลย
  return Math.ceil(autoUnlockSeconds - (nowServerMs() - revealTime) / 1000);
}

/** สั่ง unlock ห้อง (เขียน locked:false) — ทุก client ทำได้, ค่าเดียวกันซ้ำไม่เป็นไร */
function unlockRoom(): void {
  if (state.currentRoom) {
    update(ref(db, `rooms/${state.currentRoom}`), { locked: false });
  }
}

// ===== Auto-unlock Timer =====
export function cancelUnlockTimer(): void {
  if (unlockCountdownId) {
    clearInterval(unlockCountdownId);
    unlockCountdownId = null;
  }
  countdownRemaining = 0;
  countdownRevealTime = null;
}

/**
 * เริ่ม countdown นับถอยหลังจากเวลาที่เหลือ (คำนวณจาก revealTime)
 * — ทุก client เรียกเองได้ ไม่ผูกกับเครื่อง PO ดังนั้น PO reload/leave แล้ว
 * ใครก็ยังนับต่อ/สั่ง unlock ได้ ห้องจะไม่ค้าง locked
 */
function startUnlockTimer(
  revealTime: number | null,
  autoUnlockSeconds: number
): void {
  cancelUnlockTimer();
  countdownRevealTime = revealTime;
  countdownRemaining = remainingSeconds(revealTime, autoUnlockSeconds);

  // หมดเวลาแล้ว (หรือห้องเก่าไม่มี revealTime) → unlock เลย ไม่ตั้ง timer
  if (countdownRemaining <= 0) {
    countdownRemaining = 0;
    updateCountdownDisplay();
    unlockRoom();
    return;
  }

  updateCountdownDisplay();
  unlockCountdownId = setInterval(() => {
    // คำนวณใหม่ทุก tick จาก server time (ใช้ offset ล่าสุด + ไม่ drift ถ้า tab ถูก throttle)
    countdownRemaining = remainingSeconds(revealTime, autoUnlockSeconds);
    if (countdownRemaining <= 0) {
      countdownRemaining = 0;
      cancelUnlockTimer();
      updateCountdownDisplay();
      unlockRoom();
      return;
    }
    updateCountdownDisplay();
  }, 1000);
}

function updateCountdownDisplay(): void {
  // แสดง countdown ในปุ่ม Unlock/Revote (ทุกคนเห็น) — focus ง่ายกว่าแถบสถานะ
  if (countdownRemaining > 0) {
    const revoteBtn = document.getElementById("btn-revote");
    if (revoteBtn) {
      revoteBtn.textContent = `🔓 Auto-unlock in ${countdownRemaining}s`;
    }
  }
}

// ===== Cards =====
export function renderCards(): void {
  cardsContainer.innerHTML = "";
  currentCards.forEach((card, i) => {
    // Force a row break before the 6th slot (start of row 2) when the grid has a
    // row 2 — keeps the 2-row × ≤5 layout that mirrors the admin config grid.
    if (i === 5 && currentCards.length > 5) {
      const br = document.createElement("div");
      br.className = "cards-break";
      cardsContainer.appendChild(br);
    }
    // Empty slot (no point configured) → hidden, but its grid position (and thus
    // the row break above) is preserved for the surrounding cards.
    if (!card.value) return;
    const el = document.createElement("div");
    el.className = "poker-card";
    el.dataset.value = card.value;
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute(
      "aria-label",
      `โหวต ${card.value}${card.label ? ` — ${card.label}` : ""}`
    );
    el.innerHTML = `
      <span class="card-value">${escapeHtml(card.value)}</span>
      ${card.label ? `<span class="card-label">${escapeHtml(card.label)}</span>` : ""}
    `;
    el.addEventListener("click", () => handleVote(card.value));
    // activeCard = the card currently focused (keyboard nav). Distinct from
    // selectedCard (voted). Sets state + .active class for the focus-ring style.
    el.addEventListener("focus", () => {
      if (el.classList.contains("disabled")) return;
      state.activeCard = card.value;
      el.classList.add("active");
    });
    el.addEventListener("blur", () => {
      if (state.activeCard === card.value) state.activeCard = null;
      el.classList.remove("active");
    });
    el.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleVote(card.value);
      }
    });
    cardsContainer.appendChild(el);
  });

  // Custom-input card — appended after the fixed cards when super admin enabled
  // it (settings/pokerCustomCard). Lets the user type their own point (1 decimal).
  if (customCardEnabled) {
    const el = document.createElement("div");
    el.className = "poker-card custom-card";
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("aria-label", "โหวตค่ากำหนดเอง");
    // คำอธิบายใต้การ์ด = ที่ super admin ตั้งไว้ (real-time) · ว่าง = default
    const customLabel = customCardDesc ? escapeHtml(customCardDesc) : "Custom<br>(Enter)";
    el.innerHTML = `
      <input type="number" class="custom-point-input" placeholder="…" min="0" step="0.1" inputmode="decimal" aria-label="point กำหนดเอง">
      <span class="card-label">${customLabel}</span>
    `;
    const input = el.querySelector<HTMLInputElement>(".custom-point-input")!;
    input.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleCustomVote(input);
      }
    });
    // Cap at 1 decimal live (number inputs ignore maxlength; guard paste/IME).
    input.addEventListener("input", () => {
      const m = input.value.match(/^\d*\.?\d{0,1}/);
      if (m && m[0] !== input.value) input.value = m[0];
    });
    input.addEventListener("click", (e: Event) => e.stopPropagation());
    el.addEventListener("click", () => input.focus());
    cardsContainer.appendChild(el);
  }

  // Re-apply disabled + selected state so a live re-render (admin changed cards)
  // doesn't flash an enabled / un-selected set before the next room-data tick.
  if (cardsDisabled) {
    document
      .querySelectorAll(".poker-card")
      .forEach((el) => el.classList.add("disabled"));
    document.querySelectorAll(".custom-point-input").forEach((el) => {
      (el as HTMLInputElement).disabled = true;
    });
  }
  applyCardSelection();
}

/** Apply the `.selected` highlight to the voted card, including the custom-input
 *  card. The custom card is selected when the vote was made through it, or when
 *  the value matches no fixed card (e.g. a custom vote restored from the DB on
 *  reload); its input then mirrors the voted value so it survives re-renders. */
function applyCardSelection(): void {
  const allCards = Array.from(document.querySelectorAll<HTMLElement>(".poker-card"));
  allCards.forEach((el) => el.classList.remove("selected"));
  const sel = state.selectedCard;
  if (!sel) return;
  const customCard = document.querySelector<HTMLElement>(".poker-card.custom-card");
  const customInput = customCard?.querySelector<HTMLInputElement>(".custom-point-input");
  const matchesFixed = allCards.some(
    (el) => !el.classList.contains("custom-card") && el.dataset.value === sel,
  );
  const useCustom = (state.selectedCardCustom || !matchesFixed) && !!customCard;
  if (useCustom) {
    customCard!.classList.add("selected");
    if (customInput) customInput.value = sel;
  } else {
    allCards
      .filter((el) => !el.classList.contains("custom-card") && el.dataset.value === sel)
      .forEach((el) => el.classList.add("selected"));
  }
}

/**
 * Listen to the global custom poker cards at `settings/pokerCards` and re-render
 * live whenever super admin changes them. Mirrors the module-scope serverTimeOffset
 * listener above. Registered once in init() (global config — not per-room).
 * Absent/empty snapshot falls back to DEFAULT_POKER_CARDS.
 */
/** ถอด event บันทึก ClickUp รอบก่อน (กัน stacking ถ้า init ถูกเรียกซ้ำ) */
let unsubSaveState: (() => void) | null = null;

export function initPokerCardsListener(): void {
  // ปุ่มบันทึก ClickUp ต้องเปลี่ยนเป็น "…กำลังบันทึก"/กลับค่าเดิม ทันทีที่กด/จบ
  // ไม่ต้องรอ room tick — ระหว่างบันทึกห้องอาจนิ่ง onValue ไม่ยิง ปุ่มจะดูค้าง
  unsubSaveState?.();
  unsubSaveState = onSaveStateChange(() => {
    if (lastRoomData) renderSaveButton(lastRoomData);
  });
  onValue(ref(db, "settings/pokerCards"), (snap) => {
    const val = snap.val();
    // Use stored cards only if at least one slot has a point; otherwise (absent
    // snapshot, or admin cleared every slot) fall back to the default seed so
    // poker is never left empty.
    currentCards = hasConfiguredCards(val) ? (val as CardDef[]) : DEFAULT_POKER_CARDS;
    renderCards();
  });
  // Custom-input card toggle (separate path so the fixed grid stays clean).
  onValue(ref(db, "settings/pokerCustomCard"), (snap) => {
    customCardEnabled = !!snap.val();
    renderCards();
  });
  // คำอธิบายใต้การ์ด Custom — แก้ที่หน้า super admin แล้วทุกห้องเห็นใหม่ทันที
  onValue(ref(db, "settings/pokerCustomCardDesc"), (snap) => {
    const v = snap.val();
    customCardDesc = typeof v === "string" ? v.trim() : "";
    renderCards();
  });
}

// ===== Voting Actions =====
/** เช็คก่อนเขียน vote — อ่านสถานะห้องล่าสุดจาก DB ตอนกดจริง
 *  (.disabled บนการ์ดเป็นแค่ชั้น UI — คีย์บอร์ด Enter หรือ event ที่มุดเข้ามา
 *  ยังไปถึง handler ได้ ต้องกันที่ logic เสมอ)
 *  คืน true = โหวตต่อไม่ได้ (toast บอกเหตุผลแล้วในฟังก์ชัน)
 *  req 14 — No Need Test: QA ถูกตัดออกจากรอบนี้ อ่าน role จาก users ในห้อง
 *  โดยตรง (ค่าจริงล่าสุด ไม่ใช้ state ฝั่งเครื่อง กันกรณี room tick ยังไม่มาถึง) */
async function voteBlocked(useCustomVote = false): Promise<boolean> {
  const roomSnap = await get(ref(db, `rooms/${state.currentRoom}`));
  if (!roomSnap.exists()) return true; // ห้องถูกลบไปแล้ว — ไม่มีที่ให้เขียน vote
  const roomVal = roomSnap.val() as RoomData;
  if (roomVal.locked) {
    showToast("Voting is locked");
    return true;
  }
  // Permission engine — vote ทั้งสองแบบใช้ actual role เป็นฐาน (registry actualRoleOnly)
  // individual override เท่านั้นที่จำกัดได้ (เช่น role template ปิด หรือ deny รายคน)
  const permKey = useCustomVote ? "voting_custom_vote" : "voting_vote";
  if (!can(permKey)) {
    showToast("🚫 คุณไม่มีสิทธิ์โหวตในห้องนี้");
    return true;
  }
  const myRole = state.currentUser
    ? roomVal.users?.[state.currentUser.uid]?.role
    : null;
  if (roomVal.noNeedTest === true && myRole === "qa") {
    showToast("🚫 No Need Test — ไม่ต้องใส่ point รอบนี้");
    return true;
  }
  if (roomVal.noNeedDev === true && myRole === "dev") {
    showToast("🚫 No Need Dev — ไม่ต้องใส่ point รอบนี้");
    return true;
  }
  if (roomVal.noNeedUx === true && myRole === "ux") {
    showToast("🚫 No Need UX/UI — ไม่ต้องใส่ point รอบนี้");
    return true;
  }
  return false;
}

export async function handleVote(value: string): Promise<void> {
  if (!state.currentRoom || !state.currentUser) return;
  if (await voteBlocked()) return;

  state.selectedCardCustom = false;
  state.selectedCard = value;
  applyCardSelection();
  // Clear the custom-input card (if any) when voting a fixed-point card.
  document.querySelectorAll(".custom-point-input").forEach((el) => {
    (el as HTMLInputElement).value = "";
  });

  await set(
    ref(db, `rooms/${state.currentRoom}/users/${state.currentUser.uid}/vote`),
    value
  );
}

/** Vote with a custom point typed into the custom card's input. Accepts positive
 *  numbers with ≤1 decimal (both "0.5" and ".5"); canonicalizes ".5" → "0.5". */
export async function handleCustomVote(input: HTMLInputElement): Promise<void> {
  if (!state.currentRoom || !state.currentUser) return;
  const raw = input.value.trim();
  if (!raw) return;
  if (!/^(\d+\.?\d{0,1}|\.\d{1})$/.test(raw)) {
    showToast("❌ ระบุตัวเลข (ทศนิยมไม่เกิน 1 ตำแหน่ง)");
    return;
  }
  if (await voteBlocked(true)) return;
  const value = String(parseFloat(raw)); // ".5" → "0.5", "5." → "5"
  state.selectedCardCustom = true;
  state.selectedCard = value;
  applyCardSelection(); // highlight the custom card + mirror value into its input
  await set(
    ref(db, `rooms/${state.currentRoom}/users/${state.currentUser.uid}/vote`),
    value
  );
  showToast("✅ โหวต: " + value);
}

// ===== Kick User (ผู้มีสิทธิ์ room_kick_member — PO ตาม template + ผู้ได้รับมอบ) =====
export async function handleKick(targetUid: string, targetName: string): Promise<void> {
  if (!state.currentRoom || !can("room_kick_member")) return;
  // Mark offline + left (instead of removing the record) so the user stays
  // in the Wheel for history. `kicked` flag still lets the client detect it
  // and leave the room. On rejoin, joinRoom() clears both flags.
  await update(ref(db, `rooms/${state.currentRoom}`), {
    [`kicked/${targetUid}`]: true,
    [`users/${targetUid}/online`]: false,
    [`users/${targetUid}/left`]: true,
    [`users/${targetUid}/vote`]: null,
  });
  sendSystemMessage(`🥾 ${targetName} ถูกเตะออกจากห้อง`);
  showToast(`เตะ ${targetName} ออกจากห้องแล้ว`);
}

/** กัน double-click ของ Reveal/Reset — ทั้งคู่เป็น get→update ถ้ากดซ้อนจะได้สอง
 *  revealTime/speakers คนละชุดเขียนทับกัน (countdown เด้ง ลำโพงเปลี่ยนกลางอากาศ) */
let roomActionInFlight = false;

export async function handleReveal(): Promise<void> {
  if (!state.currentRoom || !can("voting_reveal") || roomActionInFlight) return;
  roomActionInFlight = true;
  try {
    await doReveal();
  } finally {
    roomActionInFlight = false;
  }
}

async function doReveal(): Promise<void> {
  // อ่านทั้งห้องเพื่อเอา users + speakerCounts ใน round-trip เดียว
  const roomSnap = await get(ref(db, `rooms/${state.currentRoom}`));
  if (!roomSnap.exists()) return;
  const roomVal = roomSnap.val() as RoomData;
  const users = roomVal.users || {};
  const userList = Object.entries(users);

  // Check if all non-PO users who haven't intentionally left have voted.
  // Offline users (tab close/unload) still count — they remain in the room
  // and PO can kick them if they don't come back.
  // (ผู้คุมห้อง = po + admin ตาม isPO — ให้ตรงกับ pendingVoters ใน updateUI
  //  ไม่งั้น super admin ที่นั่งดูอยู่ block การ reveal โดยไม่เคยถูกเตือน)
  // No Need Test ทำงาน → QA ไม่ต้องใส่ point รอบนี้ = ไม่ถูกนับเป็น "ยังไม่โหวต"
  // (อ่านจาก flag ของห้องโดยตรง — นิยามเดียวกับ nudge/qaReady ไม่งั้น PO reveal
  //  ไม่ได้เพราะ modal เตือนให้ QA ใส่ point ทั้งที่ไม่ต้องใส่)
  // No Need Dev / UX/UI ทำงานแบบเดียวกันกับ role ของตัวเอง
  const noNeedTest = roomVal.noNeedTest === true;
  const noNeedDev = roomVal.noNeedDev === true;
  const noNeedUx = roomVal.noNeedUx === true;
  const notVoted = userList.filter(
    ([, user]) =>
      user.role !== "po" &&
      user.role !== "admin" &&
      user.left !== true &&
      user.vote == null &&
      !(noNeedTest && user.role === "qa") &&
      !(noNeedDev && user.role === "dev") &&
      !(noNeedUx && user.role === "ux"),
  );
  if (notVoted.length > 0) {
    const names = notVoted.map(([, u]) => u.name).join(", ");
    showNotVotedModal(names);
    return;
  }

  // All voted — proceed with reveal
  const grouped = groupUsers(userList);
  const prevCounts: Record<string, number> = FEATURES.speakerRotate
    ? { ...(roomVal.speakerCounts ?? {}) }
    : {};
  const speakerSet = pickSpeakers(grouped, prevCounts);
  const speakers: Record<string, boolean> = {};
  speakerSet.forEach((uid) => {
    speakers[uid] = true;
  });

  const updates: Record<string, unknown> = {
    revealed: true,
    locked: true,
    revealTime: serverTimestamp(), // เก็บเวลาตอน reveal เพื่อคำนวณ auto-unlock ที่เหลือ
    drinkers: speakers, // Firebase field kept as "drinkers" for backward compat
  };

  // เก็บ/อัปเดต count เฉพาะตอนเปิดฟีเจอร์ (ปิด = uniform random, ไม่ track count)
  if (FEATURES.speakerRotate) {
    const nextCounts = { ...prevCounts };
    speakerSet.forEach((uid) => {
      nextCounts[uid] = (nextCounts[uid] ?? 0) + 1;
    });
    updates.speakerCounts = nextCounts;
  }

  await update(ref(db, `rooms/${state.currentRoom}`), updates);
}

export async function handleReset(): Promise<void> {
  if (!state.currentRoom || !can("voting_reset") || roomActionInFlight) return;
  roomActionInFlight = true;
  try {
    await doReset();
  } finally {
    roomActionInFlight = false;
  }
}

async function doReset(): Promise<void> {
  cancelUnlockTimer();

  // payload ล้างรอบโหวต (ใช้ร่วมกับ "เคลียร์ task" — ดู roomReset.ts)
  const updates = await buildRoundResetUpdates();
  if (updates) {
    await update(ref(db, `rooms/${state.currentRoom}`), updates);
  }

  resetLocalVoteUi();
  showToast("Reset complete");
}

/** ผู้มีสิทธิ์ speaker_clear_counts: ล้างตัวนับพูดทั้งห้อง (reset round) — ทุกคนกลับเป็น 0
 *  ใช้ตอนอยากเริ่มรอบการหมุนเวียนผู้พูดใหม่ด้วยมือ */
export async function handleClearSpeakerCounts(): Promise<void> {
  if (!state.currentRoom || !can("speaker_clear_counts")) return;
  await update(ref(db, `rooms/${state.currentRoom}`), { speakerCounts: null });
  showToast("🎤 ล้างตัวนับพูดแล้ว (เริ่มรอบใหม่)");
}

// ===== Grouping & Speaker Picker =====
function getGroup(user: User): Role {
  if (user.role === "dev") return "dev";
  if (user.role === "qa") return "qa";
  if (user.role === "ux") return "ux";
  return "team";
}

const sortByPoint = (a: [string, User], b: [string, User]): number => {
  const parse = (v: string | null): number => {
    if (v == null) return Infinity;
    const n = parseFloat(v);
    return isNaN(n) ? Infinity : n;
  };
  return parse(a[1].vote) - parse(b[1].vote);
};

function groupUsers(userList: [string, User][]): GroupedUsers {
  const grouped: GroupedUsers = {
    team: [],
    dev: [],
    qa: [],
    ux: [],
  };
  userList.forEach((entry) => {
    // Skip users who intentionally left via the Leave button (record kept
    // for wheel/history). Offline users (tab close/unload) stay visible
    // in the list with an offline dot — they're still part of the session.
    if (entry[1].left === true) return;
    grouped[getGroup(entry[1])].push(entry);
  });
  grouped.team.sort(sortByPoint);
  grouped.dev.sort(sortByPoint);
  grouped.qa.sort(sortByPoint);
  grouped.ux.sort(sortByPoint);
  return grouped;
}

/** Wording สรุปความเห็นของ role หลัง reveal — แสดงในหัวคอลัมน์ role:
 *  "" = ยังไม่มีใครโหวต · "รับจบ สวยๆ" = มีคนโหวตคนเดียว ·
 *  "จิตใจตรงกัน" = ทุกคนให้คะแนนเท่ากัน · "คุยกันหน่อย" = โหวตต่างกัน */
function calcConsensus(list: [string, User][]): string {
  const nums = list
    .filter(([, u]) => u.vote != null)
    .map(([, u]) => parseFloat(u.vote!))
    .filter((n) => !isNaN(n));
  if (nums.length === 0) return "";
  if (nums.length === 1) return "รับจบ สวยๆ";
  if (nums.every((v) => v === nums[0])) return "จิตใจตรงกัน";
  return "คุยกันหน่อย";
}

/** Randomly pick the min-voter and max-voter per role group — they must explain their estimate. */
/** Weighted pick — ถ่วงน้ำหนักสมาชิกใน pool: คนที่เคยถูกสุ่มให้พูด (count สูง) จะมีโอกาสลดลง
 *  mirror wheel.ts pickWeightedIndex (DECAY^count + running-sum selection) */
function pickSpeakers(
  grouped: GroupedUsers,
  counts: Record<string, number> = {},
): Set<string> {
  const speakers = new Set<string>();
  const pickOne = (pool: [string, User][]) => {
    if (pool.length <= 1) return pool[0];
    // ปิดฟีเจอร์ → uniform random (ของเดิม)
    if (!FEATURES.speakerRotate) {
      return pool[Math.floor(Math.random() * pool.length)];
    }
    // เปิดฟีเจอร์ → weighted random (0.7^count)
    const weights = pool.map(([uid]) =>
      Math.pow(SPEAKER_WEIGHT_DECAY, counts[uid] ?? 0),
    );
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r < 0) return pool[i];
    }
    return pool[pool.length - 1]; // float rounding edge
  };
  const processGroup = (list: [string, User][]) => {
    const voted = list.filter(([, u]) => u.vote != null);
    const nums = voted
      .map(([, u]) => parseFloat(u.vote!))
      .filter((n) => !isNaN(n));
    if (nums.length <= 1) return;
    const allSame = nums.every((v) => v === nums[0]);
    if (allSame) return;
    const minVal = Math.min(...nums);
    const maxVal = Math.max(...nums);
    const minVoters = voted.filter(([, u]) => parseFloat(u.vote!) === minVal);
    const maxVoters = voted.filter(([, u]) => parseFloat(u.vote!) === maxVal);
    speakers.add(pickOne(minVoters)[0]);
    speakers.add(pickOne(maxVoters)[0]);
  };
  processGroup(grouped.team);
  processGroup(grouped.dev);
  processGroup(grouped.qa);
  processGroup(grouped.ux);
  return speakers;
}

/** Reset join/leave tracking — call on join/leave so the next updateUI seeds fresh
 *  instead of comparing against the previous room's occupants. */
export function resetPresenceTracking(): void {
  prevInRoomUids = null;
}

/** Play local in.mp3/out.mp3 when ANOTHER user joins or intentionally leaves the room.
 *  Each client detects independently from its onValue snapshot — no Firebase broadcast
 *  (keeps these out of the sound board and avoids double-play).
 *  - "in room" = record exists and `left !== true` (offline-but-present still counts)
 *  - leave = uid transitions to `left: true` or is removed (Leave button / kick)
 *  - gated by FEATURES.sound; never plays for the acting user (state.currentUid)
 *  - one cue per tick so a simultaneous multi-user change isn't an audio pile-up */
function detectJoinLeave(users: Record<string, User>): void {
  if (!FEATURES.sound) {
    prevInRoomUids = null;
    return;
  }

  const currentUids = new Set<string>();
  for (const [uid, u] of Object.entries(users)) {
    if (u.left !== true) currentUids.add(uid);
  }

  // First snapshot after (re)join — seed baseline, no cue
  if (prevInRoomUids === null) {
    prevInRoomUids = currentUids;
    return;
  }

  // Someone joined: present now, absent before
  for (const uid of currentUids) {
    if (!prevInRoomUids.has(uid) && uid !== state.currentUid) {
      void playSound(JOIN_SOUND_FILE);
      break;
    }
  }
  // Someone left: present before, absent now
  for (const uid of prevInRoomUids) {
    if (!currentUids.has(uid) && uid !== state.currentUid) {
      void playSound(LEAVE_SOUND_FILE);
      break;
    }
  }

  prevInRoomUids = currentUids;
}

// ===== UI Update =====
/** roomData ล่าสุดจาก room tick — ใช้ re-render ปุ่มบันทึกตอนได้ event เริ่ม/จบบันทึก
 *  จาก clickup.ts (ช่วงนั้นอาจไม่มี room tick ใหม่ ปุ่มจะค้างถ้าไม่มีข้อมูลไว้ render) */
let lastRoomData: RoomData | null = null;

/** ปุ่มบันทึก ClickUp (admin ของห้อง — PO + deputy, หลัง reveal และมี task ปัจจุบัน)
 *  แยกจาก updateUI เพื่อเรียกซ้ำได้ทันทีเมื่อสถานะบันทึกเปลี่ยน (onSaveStateChange)
 *  req 14 — No Need Test: QA ถูกตัดออกจากรอบบันทึก (ไม่บังคับ unanimous)
 *  label แสดง "QA no need test" แทนค่า/✗ ของ QA */
function renderSaveButton(roomData: RoomData): void {
  const showSaveBtn =
    can("clickup_save_points") &&
    FEATURES.clickup &&
    state.currentRoom !== ADMIN_ROOM &&
    (roomData.revealed || false) &&
    Boolean(roomData.activeTask);
  btnSaveClickup.style.display = showSaveBtn ? "" : "none";
  if (!showSaveBtn) return;
  if (isSaveInFlight()) {
    // กำลังบันทึกอยู่ (updateUI ทับ label ทุก tick — ต้องเช็คก่อน logic label ปกติ)
    btnSaveClickup.disabled = true;
    btnSaveClickup.textContent = "…กำลังบันทึก";
    return;
  }
  // state.noNeedTest = mirror จาก tick ล่าสุด (optimistic ตอน admin เพิ่งติ๊ก)
  // roomData.noNeedTest = ค่าจากห้อง — OR รวมเพื่อให้ PO เห็น label ใหม่ทันทีไม่ต้องรอ tick
  // (No Need Dev ใช้กลไกเดียวกัน · No Need UX/UI ไม่เกี่ยวกับปุ่มบันทึก — UX ไม่มี field)
  const noNeedTest = state.noNeedTest || roomData.noNeedTest === true;
  const noNeedDev = state.noNeedDev || roomData.noNeedDev === true;
  const groomMode = roomData.groomMode ?? "groom";
  const notLeft = Object.entries(roomData.users ?? {}).filter(([, u]) => !u.left);
  const devList = notLeft.filter(([, u]) => u.role === "dev");
  const qaList = notLeft.filter(([, u]) => u.role === "qa");
  const parts: string[] = [];
  if (groomMode === "pre") {
    // Pre-Groom: label แสดงช่วง min-max ที่จะคอมเม้นลงการ์ด
    const dev = noNeedDev ? null : rangeFor(devList);
    const qa = noNeedTest ? null : rangeFor(qaList);
    if (noNeedDev) parts.push("Dev no need dev");
    else if (dev !== null) parts.push(`Dev ${dev}`);
    if (noNeedTest) parts.push("QA no need test");
    else if (qa !== null) parts.push(`QA ${qa}`);
    btnSaveClickup.textContent = parts.length
      ? `🌱 บันทึก Pre-Groom (${parts.join(" · ")})`
      : "🌱 บันทึก Pre-Groom";
    btnSaveClickup.disabled = false;
  } else {
    // Groom: ค่าเดียวเมื่อทุกคนใน role โหวตเท่ากัน · ✗ = role นั้นยังไม่ตรงกัน
    const dev = noNeedDev ? null : unanimousFor(devList);
    const qa = noNeedTest ? null : unanimousFor(qaList);
    if (noNeedDev) parts.push("Dev no need dev");
    else if (dev !== null) parts.push(`Dev ${dev}`);
    else if (devList.length > 0) parts.push("Dev ✗");
    if (noNeedTest) parts.push("QA no need test");
    else if (qa !== null) parts.push(`QA ${qa}`);
    else if (qaList.length > 0) parts.push("QA ✗");
    btnSaveClickup.textContent = parts.length
      ? `💾 บันทึก ClickUp (${parts.join(" · ")})`
      : "💾 บันทึก ClickUp";
    // ปุ่มกดไม่ได้จนกว่าทุก role ที่มีสมาชิกจะโหวตเท่ากันครบ (และมีค่าให้บันทึกอย่างน้อย 1 role)
    // noNeedDev/noNeedTest → role นั้นไม่นับ readiness (ไม่ได้จะบันทึก point อยู่แล้ว)
    const devReady = noNeedDev || devList.length === 0 || dev !== null;
    const qaReady = noNeedTest || qaList.length === 0 || qa !== null;
    btnSaveClickup.disabled = !(devReady && qaReady && (dev !== null || qa !== null));
  }
  btnSaveClickup.title = btnSaveClickup.disabled
    ? "รอให้ทุก role โหวตได้ค่าเดียวกันก่อน"
    : "";
}

/** req 14 — เรียกเมื่อ toggle checkbox No Need Test เพื่อ re-render ปุ่มบันทึกทันที
 *  (label/disable ต้องสะท้อนว่า QA ถูกตัดออก ไม่ต้องรอ room tick ถัดไป) */
export function refreshSaveButtonState(): void {
  if (lastRoomData) renderSaveButton(lastRoomData);
}

/** Re-render UI ทั้งห้องจาก room snapshot ล่าสุด — ใช้ตอน permission เปลี่ยนแบบ
 *  real-time (super admin ให้/เพิกถอนสิทธิ์) เพราะการเปลี่ยน permission ไม่ไปแตะ
 *  ข้อมูลห้อง onValue ของห้องจึงไม่ยิง tick เอง — เรียกผ่าน onPermissionsChanged */
export function rerenderFromLastRoomData(): void {
  if (lastRoomData) updateUI(lastRoomData);
}

export function updateUI(roomData: RoomData): void {
  const users = roomData.users || {};
  const revealed = roomData.revealed || false;
  const locked = roomData.locked || false;
  // mirror สถานะ No Need Test จากห้อง (ใช้ร่วมทุกเครื่อง — checkbox มีแค่ฝั่ง admin
  // การอ่านจาก roomData ทำให้เครื่อง QA/dev รู้สถานะนี้ด้วย: ล็อคการ์ด QA ฯลฯ)
  state.noNeedTest = roomData.noNeedTest === true;
  state.noNeedDev = roomData.noNeedDev === true;
  state.noNeedUx = roomData.noNeedUx === true;
  state.hotFix = roomData.hotFix === true;
  const userList = Object.entries(users);

  detectJoinLeave(users);

  // Reveal/Reset/ลบห้อง — แยกสิทธิ์ราย action ตาม permission engine
  // (super admin แก้สิทธิ์ real-time → updateUI ถูกเรียกใหม่ผ่าน onPermissionsChanged)
  btnReveal.style.display = can("voting_reveal") ? "" : "none";
  btnReset.style.display = can("voting_reset") ? "" : "none";
  const btnDeleteRoom = document.getElementById("btn-delete-room") as HTMLButtonElement;
  if (btnDeleteRoom) btnDeleteRoom.style.display = can("room_delete") ? "" : "none";

  // ClickUp task banner (ทุกคน) + ปุ่มบันทึกคะแนน (PO เท่านั้น — หลัง reveal และมี task ปัจจุบัน)
  lastRoomData = roomData;
  renderTaskBanner(roomData.activeTask ?? null, roomData.groomMode ?? "groom");
  renderSaveButton(roomData);
  // เตือน PO ให้ดึง task เมื่อมีคนเริ่มโหวตแต่ยังไม่มี task (เรียกทุก tick — sync real-time)
  updateTaskRequiredReminder(roomData);

  // แถบสถานะ default คือแสดง — ซ่อนเฉพาะกรณี "โหวตแล้ว" ใน branch ล่าง
  // Task gate — ห้อง poker ที่ต้องมี task (ยังไม่ได้ติ๊ก "Groom ไม่มี Task") แต่ PO
  // ยังไม่ดึง task = ล็อคการ์ดห้ามคลิก point กันโหวตก่อนรู้ task แล้ว nudge
  // "เพื่อนสมาชิกรอคุณอยู่" ขึ้นผิดจังหวะ — banner เขียนอยู่แล้วว่า "กรุณาดึง Task
  // ก่อนดำเนินการโหวต" ตอนนี้บังคับจริง · ปลดล็อคแบบ real-time เมื่อ PO ดึง task
  // สำเร็จ หรือ admin ติ๊ก Groom ไม่มี Task (sync ทั้งห้อง) · ห้อง Wheel/admin
  // ไม่เกี่ยวกับ ClickUp จึงไม่ล็อค
  const taskGate =
    FEATURES.clickup &&
    !state.isWheelRoom &&
    state.currentRoom !== ADMIN_ROOM &&
    !roomData.noNeedTask &&
    !roomData.activeTask;
  // QA gate — No Need Test ทำงาน: เครื่องของ QA เองถูกล็อคการ์ด ไม่ต้องใส่ point
  // รอบนี้ (point เดิมถูกเคลียร์ตอน admin ติ๊กแล้ว) — dev/PO ไม่กระทบ
  // Dev gate / UX gate — No Need Dev / UX/UI ทำงานแบบเดียวกันกับ role ของตัวเอง
  const qaGate =
    state.noNeedTest &&
    state.currentRole === "qa" &&
    FEATURES.clickup &&
    !state.isWheelRoom &&
    state.currentRoom !== ADMIN_ROOM;
  const devGate =
    state.noNeedDev &&
    state.currentRole === "dev" &&
    FEATURES.clickup &&
    !state.isWheelRoom &&
    state.currentRoom !== ADMIN_ROOM;
  const uxGate =
    state.noNeedUx &&
    state.currentRole === "ux" &&
    FEATURES.clickup &&
    !state.isWheelRoom &&
    state.currentRoom !== ADMIN_ROOM;
  votingStatus.style.display = "";
  if (locked && revealed) {
    statusDot.className = "status-dot locked";
    statusText.textContent = "Voting locked — Results revealed";
    if (can("voting_reveal")) btnReveal.style.display = "none";
    // ทุกคนเห็นปุ่ม Unlock (แสดง countdown) — แต่กดได้เฉพาะ admin ของห้อง (PO + deputy)
    addRevoteButton();
    const revealTime = roomData.revealTime ?? null;
    // ทุกคนรัน countdown (ไม่ใช่แค่ PO) — restart เมื่อ revealTime เปลี่ยน
    if (countdownRevealTime !== revealTime) {
      startUnlockTimer(
        revealTime,
        roomData.autoUnlockSeconds || AUTO_UNLOCK_SECONDS
      );
    } else if (countdownRemaining > 0) {
      // timer เดิมยังนับอยู่ — refresh statusText ให้แสดง countdown
      updateCountdownDisplay();
    }
  } else if (locked) {
    statusDot.className = "status-dot locked";
    statusText.textContent = "Voting locked";
    if (can("voting_reveal")) btnReveal.style.display = "none";
  } else if (taskGate && !can("clickup_fetch_task")) {
    cancelUnlockTimer();
    // ยังไม่ได้ดึงการ์ด — แจ้งในแถวสถานะ (ที่เดียวกับ "Voting locked") ให้สมาชิก
    // รู้ว่าการ์ดกดไม่ได้เพราะรอ PO ดึง task ไม่ใช่ระบบพัง
    // เฉพาะคนที่ดึง task ไม่ได้ — ผู้มีสิทธิ์ clickup_fetch_task (PO/deputy/ผู้ได้รับมอบ)
    // เห็นแถบเตือนบนหัว banner + mascot เตือนอยู่แล้ว ข้อความนี้จึงซ้ำซ้อน (โดยเฉพาะ
    // หลังบันทึก point จบรอบ = task ถูกเคลียร์) → ตกไป branch ล่าง = ซ่อนแถบสถานะ
    statusDot.className = "status-dot";
    statusText.textContent = "🔒 ยังไม่ได้ดึงการ์ด — รอ PO ดึง Task จาก ClickUp ก่อนโหวต";
    const existing = document.getElementById("btn-revote");
    if (existing) existing.remove();
  } else if (qaGate) {
    cancelUnlockTimer();
    // No Need Test — QA ไม่ต้องใส่ point รอบนี้ (การ์ดถูกล็อคอยู่)
    statusDot.className = "status-dot";
    statusText.textContent = "🚫 No Need Test — ไม่ต้องใส่ point รอบนี้";
    const existing = document.getElementById("btn-revote");
    if (existing) existing.remove();
  } else if (devGate) {
    cancelUnlockTimer();
    // No Need Dev — Dev ไม่ต้องใส่ point รอบนี้ (การ์ดถูกล็อคอยู่)
    statusDot.className = "status-dot";
    statusText.textContent = "🚫 No Need Dev — ไม่ต้องใส่ point รอบนี้";
    const existing = document.getElementById("btn-revote");
    if (existing) existing.remove();
  } else if (uxGate) {
    cancelUnlockTimer();
    // No Need UX/UI — UX/UI ไม่ต้องใส่ point รอบนี้ (การ์ดถูกล็อคอยู่)
    statusDot.className = "status-dot";
    statusText.textContent = "🚫 No Need UX/UI — ไม่ต้องใส่ point รอบนี้";
    const existing = document.getElementById("btn-revote");
    if (existing) existing.remove();
  } else {
    cancelUnlockTimer();
    // ไม่ล็อคและไม่รอ task (รวมถึง PO ที่กำลังรอดึง task — มีแถบเตือนบนหัว + mascot
    // เตือนแทนแล้ว) = ซ่อนแถบสถานะไปเลย (เดิมแสดง "Select your estimate"
    // รกเกินจำเป็น — สถานะโหวตเห็นจาก ✅ / highlight บนการ์ดผู้เล่นอยู่แล้ว)
    votingStatus.style.display = "none";
    const existing = document.getElementById("btn-revote");
    if (existing) existing.remove();
  }

  const disableVoting = locked || taskGate || qaGate || devGate || uxGate;
  // permission แยกการ์ด fixed (voting_vote) กับการ์ด custom (voting_custom_vote)
  const voteAllowed = can("voting_vote");
  const customVoteAllowed = can("voting_custom_vote");
  const cardsAllDisabled = disableVoting || (!voteAllowed && !customVoteAllowed);
  cardsDisabled = cardsAllDisabled; // renderCards ใช้ re-apply ตอน re-render กลางคัน
  document.querySelectorAll(".poker-card").forEach((el) => {
    if (el.classList.contains("custom-card")) return; // custom จัดการที่ input ด้านล่าง
    el.classList.toggle("disabled", disableVoting || !voteAllowed);
  });
  document.querySelectorAll(".custom-point-input").forEach((el) => {
    (el as HTMLInputElement).disabled = disableVoting || !customVoteAllowed;
  });

  if (state.currentUser && users[state.currentUser.uid]) {
    const myVote = users[state.currentUser.uid].vote;
    state.selectedCard = myVote;
    applyCardSelection();
  }

  // Participants — diff-based update
  const grouped = groupUsers(userList);
  // ── Last-voter nudge: "คนสุดท้ายที่ยังไม่โหวต" นับแยกตาม role — ห้ามรวมกัน
  // แต่ละ role มี last voter ของตัวเอง: dev เหลือคนเดียว = การ์ด dev คนนั้นถูกเตือน
  // แม้ QA/UX จะยังไม่โหวตอยู่กี่คนก็ตาม (และกลับกัน) — จะได้รู้ว่า role ไหนยังไม่ใส่
  // point · deputy (เช่น Dev Cing) มี role เป็น dev ก็นับเป็น dev ตาม role จริง ไม่ใช่ po
  // No Need Test ทำงาน → QA ไม่ต้องโหวต = ไม่นับกลุ่ม QA (นิยามเดียวกับ qaReady ตอน reveal)
  // คำนวณจาก snapshot จริงทุก tick → ไม่เตือนผิดคน หยุดทันทีเมื่อโหวต (ไม่ทำงานตอน lock/reveal)
  // Task gate ล็อคอยู่ = โหวตไม่ได้อยู่แล้ว ไม่ nudge ใครทั้งนั้นจนกว่าจะมี task
  const lastVoterUids = new Set<string>();
  if (!locked && !revealed && !taskGate) {
    // อ่านจาก roomData (ไม่ใช่ checkbox ของเครื่องนี้) — เครื่อง QA/dev ก็ต้องรู้
    // No Need Dev / UX/UI ทำงาน → role นั้นไม่ต้องโหวต = ไม่ nudge เช่นเดียวกับ QA
    const noNeedTest = roomData.noNeedTest === true;
    const noNeedDev = roomData.noNeedDev === true;
    const noNeedUx = roomData.noNeedUx === true;
    const pendingByRole = new Map<string, [string, User][]>();
    for (const entry of userList) {
      const u = entry[1];
      if (u.role === "po" || u.role === "admin" || u.left === true || u.vote != null) continue;
      if (noNeedTest && u.role === "qa") continue;
      if (noNeedDev && u.role === "dev") continue;
      if (noNeedUx && u.role === "ux") continue;
      const list = pendingByRole.get(u.role);
      if (list) list.push(entry);
      else pendingByRole.set(u.role, [entry]);
    }
    for (const list of pendingByRole.values()) {
      if (list.length === 1) lastVoterUids.add(list[0][0]);
    }
  }
  const speakers = new Set<string>(
    roomData.drinkers ? Object.keys(roomData.drinkers) : []
  );
  // speakerCounts = จำนวนครั้งที่แต่ละ uid ถูกสุ่มให้พูด (round-robin);
  // {} เมื่อปิดโชว์ไมค์ → micText คืน "" ทั้งหมด (gate เดียวคุมทั้ง feature-off และ count 0)
  const speakerCounts: Record<string, number> =
    FEATURES.speakerRotate && roomData.speakerCounts ? roomData.speakerCounts : {};
  // Count everyone still in the room — online AND offline users count,
  // but kicked/intentionally-left users (left === true) are excluded to
  // match the rendered list (groupUsers filters them out above).
  const inRoom = userList.filter(([, u]) => u.left !== true).length;
  participantCount.textContent = String(inRoom);

  type RoleKey = "po" | "dev" | "qa" | "ux" | "admin";
  const roleIcons: Record<RoleKey, string> = {
    po: "📋",
    dev: "👨‍💻",
    qa: "🐛",
    ux: "🎨",
    admin: "🛡️",
  };

  const updateVoteSpan = (
    span: HTMLElement,
    user: User,
    role: RoleKey
  ) => {
    if (revealed && user.vote) {
      span.className = `participant-vote revealed ${role}`;
      span.textContent = user.vote;
    } else if (user.vote) {
      span.className = "participant-vote voted-icon";
      span.textContent = "Voted ✅";
    } else {
      span.className = "participant-vote estimating-icon";
      span.textContent = "⏳ Estimating...";
    }
  };

  /** ข้อความไมค์ใต้ชื่อ: "" = ยังไม่พูด/ปิด feature, "🎤 (n)" = พูดแล้ว n ครั้ง */
  const micText = (uid: string): string => {
    const c = speakerCounts[uid] ?? 0;
    return c >= 1 ? `🎤 (${c})` : "";
  };

  /** แถบเตือน "เพื่อนสมาชิกรอคุณอยู่" ของ last voter — animation เบา ไม่รบกวน */
  const buildLastVoterLabel = (): HTMLElement => {
    const label = document.createElement("div");
    label.className = "last-voter-label";
    label.textContent = "👀 เพื่อนสมาชิกรอคุณอยู่";
    return label;
  };

  /** Build the kick button — opens the reusable confirm modal on click. */
  const buildKickButton = (uid: string, user: User): HTMLElement => {
    const kickBtn = document.createElement("button");
    kickBtn.type = "button";
    kickBtn.className = "btn-kick";
    kickBtn.title = "เตะออกจากห้อง";
    kickBtn.setAttribute("aria-label", "เตะออกจากห้อง");
    kickBtn.textContent = "🥾";
    kickBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // Read the current name from the DOM so a rejoin under a new name is reflected immediately
      const card = kickBtn.closest(".participant-card");
      const nameEl = card?.querySelector<HTMLElement>(".participant-name");
      const name = nameEl?.textContent || user.name || "Unknown";
      showConfirmModal({
        title: "เตะออกจากห้อง?",
        message: `จะเตะ ${name} ออกจากห้องทันที`,
        confirmText: "เตะ",
        onConfirm: () => handleKick(uid, name),
      });
    });
    return kickBtn;
  };

  const createCard = (uid: string, user: User, role: RoleKey): HTMLElement => {
    const isOnline = user.online !== false;
    const card = document.createElement("div");
    card.className =
      "participant-card slide-in" +
      (user.vote ? " voted" : "") +
      (lastVoterUids.has(uid) ? " last-voter" : "");
    card.dataset.uid = uid;

    const avatar = document.createElement("div");
    avatar.className = `participant-avatar ${role}`;
    avatar.textContent = roleIcons[role];

    const info = document.createElement("div");
    info.className = "participant-info";

    const nameEl = document.createElement("div");
    nameEl.className = "participant-name";
    nameEl.textContent = user.name || "Unknown";

    const voteSpan = document.createElement("span");
    updateVoteSpan(voteSpan, user, role);

    const statusDot = document.createElement("div");
    statusDot.className = `participant-status ${isOnline ? "online" : "offline"}`;

    info.appendChild(nameEl);
    const mics = micText(uid);
    if (mics) {
      const micRow = document.createElement("div");
      micRow.className = "speaker-mics";
      micRow.textContent = mics;
      info.appendChild(micRow);
    }
    info.appendChild(voteSpan);
    card.appendChild(avatar);
    card.appendChild(info);
    if (speakers.has(uid)) {
      const speakerLabel = document.createElement("div");
      speakerLabel.className =
        "speaker-label" + (locked ? " speaker-pulse" : "");
      speakerLabel.textContent = "📢 พูดเลยลูก";
      card.appendChild(speakerLabel);
    }
    // Last-voter nudge — แถบเตือนใต้ชื่อ (เฉพาะตอนไม่ lock/reveal)
    if (lastVoterUids.has(uid)) {
      card.appendChild(buildLastVoterLabel());
    }
    if (can("room_kick_member") && uid !== state.currentUid) {
      card.appendChild(buildKickButton(uid, user));
    }
    card.appendChild(statusDot);
    return card;
  };

  const renderGroup = (
    list: [string, User][],
    container: HTMLElement,
    role: RoleKey
  ) => {
    const existingCards = new Map<string, HTMLElement>();
    container
      .querySelectorAll<HTMLElement>(".participant-card")
      .forEach((el) => {
        existingCards.set(el.dataset.uid!, el);
      });

    const seenUids = new Set<string>();
    list.forEach(([uid, user]) => {
      seenUids.add(uid);
      const existing = existingCards.get(uid);

      if (existing) {
        const newClass =
          "participant-card" +
          (user.vote ? " voted" : "") +
          (lastVoterUids.has(uid) ? " last-voter" : "");
        if (existing.className !== newClass) existing.className = newClass;

        // Last-voter nudge — เพิ่ม/ถอด label แบบ diff (class จัดการข้างบนแล้ว
        // รวมใน newClass เพื่อไม่ให้โดนเขียนทับจน animation รีสตาร์ตทุก tick)
        const lastVoterLabel = existing.querySelector<HTMLElement>(
          ".last-voter-label"
        );
        if (lastVoterUids.has(uid) && !lastVoterLabel) {
          existing.insertBefore(
            buildLastVoterLabel(),
            existing.querySelector(".participant-status")
          );
        } else if (!lastVoterUids.has(uid) && lastVoterLabel) {
          lastVoterLabel.remove();
        }

        // Sync name (handles rejoin with a new name under the same uid)
        const nameEl = existing.querySelector<HTMLElement>(".participant-name");
        const newName = user.name || "Unknown";
        if (nameEl && nameEl.textContent !== newName) {
          nameEl.textContent = newName;
        }

        const voteSpan = existing.querySelector<HTMLElement>(
          "span.participant-vote"
        );
        if (voteSpan) updateVoteSpan(voteSpan, user, role);

        const statusDotEl = existing.querySelector<HTMLElement>(
          ".participant-status"
        );
        const isOnline = user.online !== false;
        const newStatusClass =
          "participant-status " + (isOnline ? "online" : "offline");
        if (statusDotEl && statusDotEl.className !== newStatusClass)
          statusDotEl.className = newStatusClass;

        const speakerLabel = existing.querySelector<HTMLElement>(
          ".speaker-label"
        );
        if (speakers.has(uid)) {
          if (!speakerLabel) {
            const label = document.createElement("div");
            label.className =
              "speaker-label" + (locked ? " speaker-pulse" : "");
            label.textContent = "📢 พูดเลยลูก";
            // ขวา หน้า status dot (กึ่งกลางแนวตั้ง เพราะ card align center)
            existing.insertBefore(
              label,
              existing.querySelector(".participant-status")
            );
          } else {
            speakerLabel.classList.toggle("speaker-pulse", locked);
          }
        } else if (speakerLabel) {
          speakerLabel.remove();
        }

        // Sync speaker mic counter (🎤) ใต้ชื่อ — add/update/remove แบบ diff ไม่ recreate → ไม่กระพริบ
        const micRow = existing.querySelector<HTMLElement>(".speaker-mics");
        const targetMics = micText(uid);
        if (targetMics) {
          if (!micRow) {
            const row = document.createElement("div");
            row.className = "speaker-mics";
            row.textContent = targetMics;
            nameEl?.after(row); // วางใต้ชื่อ ก่อน voteSpan
          } else if (micRow.textContent !== targetMics) {
            micRow.textContent = targetMics;
          }
        } else if (micRow) {
          micRow.remove();
        }

        // Sync kick button: add/remove based on whether the current viewer can
        // kick (room_kick_member). The confirm modal reads the name from the
        // DOM at click time, so there's no inline text to sync.
        const kickBtn = existing.querySelector<HTMLElement>(".btn-kick");
        const shouldHaveKick = can("room_kick_member") && uid !== state.currentUid;
        if (shouldHaveKick && !kickBtn) {
          const btn = buildKickButton(uid, user);
          if (statusDotEl) existing.insertBefore(btn, statusDotEl);
          else existing.appendChild(btn);
        } else if (!shouldHaveKick && kickBtn) {
          kickBtn.remove();
        }
      } else {
        container.appendChild(createCard(uid, user, role));
      }
    });

    existingCards.forEach((el, uid) => {
      if (!seenUids.has(uid)) el.remove();
    });
  };

  renderGroup(grouped.team, colTeam, "po");
  renderGroup(grouped.dev, colDev, "dev");
  renderGroup(grouped.qa, colQa, "qa");
  renderGroup(grouped.ux, colUx, "ux");

  // Hide empty columns
  const colContainers = document.querySelector(".participants-columns")!;
  const hasPo = grouped.team.length > 0;
  const hasDev = grouped.dev.length > 0;
  const hasQa = grouped.qa.length > 0;
  const hasUx = grouped.ux.length > 0;
  const visibleCount =
    (hasPo ? 1 : 0) + (hasDev ? 1 : 0) + (hasQa ? 1 : 0) + (hasUx ? 1 : 0);
  colContainers.className = `participants-columns col-${visibleCount}`;
  (colTeam.closest(".participant-col") as HTMLElement).style.display = hasPo
    ? ""
    : "none";
  (colDev.closest(".participant-col") as HTMLElement).style.display = hasDev
    ? ""
    : "none";
  (colQa.closest(".participant-col") as HTMLElement).style.display = hasQa
    ? ""
    : "none";
  (colUx.closest(".participant-col") as HTMLElement).style.display = hasUx
    ? ""
    : "none";

  // Role-consensus wording ที่หัวคอลัมน์ — หลัง reveal เท่านั้น (ดู calcConsensus)
  // ก่อน reveal / หลัง reset → เหลือแค่ชื่อ role เดิม
  // (icon role อยู่ที่ avatar ในการ์ด — หัวคอลัมน์มีแค่ชื่อ role + wording หลัง reveal)
  const setColHeader = (el: HTMLElement, label: string, wording: string) => {
    if (revealed && wording) {
      const html = `${label} <span class="consensus-wording">${wording}</span>`;
      if (el.innerHTML !== html) el.innerHTML = html;
    } else {
      if (el.textContent !== label) el.textContent = label;
    }
  };
  setColHeader(colHeaderPo, "PO", calcConsensus(grouped.team));
  setColHeader(colHeaderDev, "Dev", calcConsensus(grouped.dev));
  setColHeader(colHeaderQa, "QA", calcConsensus(grouped.qa));
  setColHeader(colHeaderUx, "UX/UI", calcConsensus(grouped.ux));
}

function addRevoteButton(): void {
  const existing = document.getElementById("btn-revote") as HTMLButtonElement | null;
  // ปุ่มถูกสร้างค้างไว้แล้ว (เช่น ออกแล้วเข้าห้องใหม่ใน session เดียวกัน) — sync สิทธิ์
  // ให้ตรงกับ permission ปัจจุบัน เผื่อสิทธิ์เปลี่ยนไประหว่างนั้น (real-time)
  if (existing) {
    existing.disabled = !can("voting_unlock");
    return;
  }

  // Unlock ก่อนครบเวลา — สิทธิ์ voting_unlock (เห็น countdown ได้ทุกคน กดได้ตามสิทธิ์)
  const canUnlock = can("voting_unlock");
  const revoteBtn = document.createElement("button");
  revoteBtn.id = "btn-revote";
  revoteBtn.className = "btn btn-revote";
  revoteBtn.textContent = "🔓 Auto-unlock…";
  // คนที่ไม่มีสิทธิ์เห็น countdown ในปุ่มเหมือนกัน แต่กดไม่ได้ (disabled)
  if (!canUnlock) revoteBtn.disabled = true;
  revoteBtn.addEventListener("click", async () => {
    if (!state.currentRoom || !can("voting_unlock")) return;
    cancelUnlockTimer();
    try {
      await update(ref(db, `rooms/${state.currentRoom}`), {
        revealed: false,
        locked: false,
        revealTime: null,
      });
      revoteBtn.remove();
      btnReveal.style.display = "";
    } catch (err) {
      // สลายล็อกไม่สำเร็จ — คืน countdown ต่อและแจ้ง ไม่ปล่อยปุ่มค้างเงียบ ๆ
      console.error("[voting] unlock failed:", err);
      updateCountdownDisplay();
      showToast(`❌ สลายล็อกไม่สำเร็จ: ${(err as Error).message}`);
    }
  });
  btnReveal.parentNode!.appendChild(revoteBtn);
}
