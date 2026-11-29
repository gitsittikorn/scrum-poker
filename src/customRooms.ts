/**
 * ============================================================
 * 🏢 Custom Rooms — ห้องแบบกำหนดเองที่ super admin เพิ่มผ่านหน้าเว็บ
 * ============================================================
 * เก็บที่ settings/customRooms/{code} = { label, requireMember } — อยู่ใต้
 * settings/ (ถาวร รอดการล้างห้อง/clear-all/scheduled cleanup เหมือน members/)
 *
 * ห้อง custom ทำงานเหมือนห้องเดิมทุกอย่าง: โผล่ใน dropdown หน้าแรก (real-time),
 * โผล่เป็น tab ใน super admin panel (ตั้ง feature ได้), ปรากฏใน Room Selector
 * ของระบบสิทธิ์ (ตั้ง access role / override รายห้องได้) และข้อมูลห้องถูกสร้าง
 * อัตโนมัติตอนคนแรก join เหมือนเดิม (rooms/{code} ใน doJoinRoom)
 *
 * requireMember = true → บังคับเลือก "ชื่อสำหรับระบุตัวตนใน ClickUp" ตอน join
 * เหมือนห้อง poker squad (REAL_NAME_ROOMS) — จึงได้ memberId → ใช้ระบบสิทธิ์เต็มรูปแบบ
 *
 * ผู้ใช้: app.ts (dropdown หน้าแรก), admin.ts (tab จัดการห้อง + room tabs),
 * room.ts (บังคับเลือกชื่อจริง), permissions/adminUi.ts (Room Selector)
 *
 * Pattern เดียวกับ members.ts: listener เดียวต่อ app + cache ลง localStorage
 * (stale-while-revalidate) + retry/backoff ถ้า listener ค้าง
 */
import { db, ref, set, update, remove, onValue, off } from "./firebase";
import { REAL_NAME_ROOMS, ROOM_OPTIONS } from "./constants";
import { showToast } from "./ui";

export interface CustomRoom {
  /** room ID จริง — ใช้เป็น Firebase key (rooms/{code}) และใน URL ?room= */
  code: string;
  /** ชื่อแสดงใน dropdown/tab (ใส่ emoji นำหน้าได้) */
  label: string;
  /** true = บังคับเลือกชื่อสมาชิกตอน join (ห้อง poker) · false = ฟอร์มเดิมแบบ TQM */
  requireMember: boolean;
  /** override สำหรับห้องเดิมของระบบ: true = ถูกซ่อน (ลบ) จากระบบ — กู้คืนได้ */
  deleted?: boolean;
}

/** ห้องในระบบหลังรวม override (ใช้แทน ROOM_OPTIONS ตรง ๆ ทุกที่ที่โชว์รายชื่อห้อง) */
export interface ManagedRoom {
  code: string;
  label: string;
  /** true = ห้อง custom, false = ห้องเดิม (อาจถูกแก้ชื่อ override) */
  custom: boolean;
}

/** รหัสที่ห้ามใช้ — ห้องเฉพาะทางของระบบ */
export const RESERVED_ROOM_CODES = ["admin", "Wheel"];

const CUSTOM_ROOMS_PATH = "settings/customRooms";
const CACHE_KEY = "scrum-poker-custom-rooms-cache";

/** รูปแบบรหัสห้อง: อักษร/ตัวเลข/_/- ยาว 2-20 (ปลอดภัยเป็น Firebase key + URL) */
export const ROOM_CODE_PATTERN = /^[A-Za-z0-9_-]{2,20}$/;

function loadCached(): Record<string, CustomRoom> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, CustomRoom> | null) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let roomsCache: Record<string, CustomRoom> = loadCached();
let listenerRef: ReturnType<typeof ref> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryCount = 0;
const subscribers = new Set<() => void>();

/** เริ่มฟัง settings/customRooms — เรียกครั้งเดียวตอน init (ทุกหน้า ไม่ใช่แค่ admin) */
export function initCustomRoomsListener(): void {
  if (listenerRef || retryTimer) return;
  attach();
  setTimeout(() => {
    if (!listenerRef) return; // ได้ snapshot แล้ว
    console.warn("[CustomRooms] First snapshot late — re-attaching listener");
    scheduleRetry();
  }, 8000);
}

function attach(): void {
  listenerRef = ref(db, CUSTOM_ROOMS_PATH);
  onValue(
    listenerRef,
    (snap) => {
      roomsCache = sanitizeRooms(snap.val());
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(roomsCache));
      } catch {
        /* quota/private mode — แค่ไม่มี instant load รอบหน้า */
      }
      retryCount = 0;
      for (const cb of subscribers) cb();
    },
    (err) => {
      console.error("[CustomRooms] Listener error:", err);
      scheduleRetry();
    },
  );
}

/** ค่าจาก DB เป็น untrusted — กรองเฉพาะรูปร่างถูกต้อง (invalid ถูกตัด ไม่พังทั้งชุด) */
function sanitizeRooms(raw: unknown): Record<string, CustomRoom> {
  const out: Record<string, CustomRoom> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [code, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ROOM_CODE_PATTERN.test(code)) continue;
    const cfg = v as Partial<CustomRoom> | null;
    if (!cfg || typeof cfg !== "object") continue;
    out[code] = {
      code,
      label: typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim().slice(0, 30) : code,
      requireMember: cfg.requireMember === true,
      deleted: cfg.deleted === true,
    };
  }
  return out;
}

function scheduleRetry(): void {
  if (retryTimer) return;
  if (listenerRef) {
    off(listenerRef);
    listenerRef = null;
  }
  const delay = Math.min(1000 * 2 ** retryCount, 15000);
  retryCount++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    attach();
  }, delay);
}

/** สมัครรับ event ตอนรายชื่อห้องเปลี่ยน (dropdown/tabs re-render) */
export function onCustomRoomsChanged(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

/** ห้อง custom ทั้งหมด เรียงตาม label a-z — ไม่รวม entry ที่เป็น override ของห้องเดิม
 *  (ห้องเดิมมี static option ของตัวเองอยู่แล้ว ถ้าใส่ซ้ำจะเป็น option ซ้อน) */
export function getCustomRooms(): CustomRoom[] {
  return Object.values(roomsCache)
    .filter((r) => !ROOM_OPTIONS.some((d) => d.code === r.code))
    .sort((a, b) => a.label.localeCompare(b.label, "th"));
}

/** รายชื่อห้องใช้งานจริงหลังรวม override ทั้งหมด: ห้องเดิม (เว้นที่ถูกซ่อน +
 *  ใช้ชื่อ override ถ้าแก้) + ห้อง custom — ใช้ทุกที่ที่โชว์/เลือกห้อง */
export function effectiveManagedRooms(): ManagedRoom[] {
  const out: ManagedRoom[] = [];
  for (const d of ROOM_OPTIONS) {
    const ov = roomsCache[d.code];
    if (ov?.deleted) continue;
    out.push({ code: d.code, label: ov?.label ?? d.label, custom: false });
  }
  for (const r of Object.values(roomsCache)) {
    if (r.deleted) continue;
    if (ROOM_OPTIONS.some((d) => d.code === r.code)) continue; // แสดงรวมกับห้องเดิมแล้ว
    out.push({ code: r.code, label: r.label, custom: true });
  }
  return out;
}

/** ห้องเดิมที่ถูกซ่อน (ลบ) — ไว้แสดงในหัวข้อ "ห้องที่ซ่อน" เพื่อกู้คืน */
export function getHiddenDefaultRooms(): { code: string; label: string }[] {
  return ROOM_OPTIONS.filter((d) => roomsCache[d.code]?.deleted).map((d) => ({
    code: d.code,
    label: roomsCache[d.code]?.label ?? d.label,
  }));
}

/** ห้องนี้ถูกซ่อนอยู่ไหม (override ของห้องเดิม) */
export function isRoomHidden(code: string): boolean {
  return roomsCache[code]?.deleted === true;
}

/** ห้อง custom ตาม code — null = ไม่มี */
export function getCustomRoom(code: string): CustomRoom | null {
  return roomsCache[code] ?? null;
}

/** ห้องบังคับเลือกชื่อสมาชิกไหม — ห้อง poker เดิม (REAL_NAME_ROOMS) + custom ที่ติ๊ก requireMember */
export function isRealNameRoom(roomCode: string): boolean {
  if (getCustomRoom(roomCode)?.requireMember) return true;
  return REAL_NAME_ROOMS.includes(roomCode);
}

/** รหัสนี้ใช้ได้ไหม (format ถูก + ไม่ชนห้องเดิม/reserved/custom ที่มีอยู่) — คืน error message หรือ null */
export function validateRoomCode(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return "พิมพ์รหัสห้องก่อน (เช่น Sprint2)";
  if (!ROOM_CODE_PATTERN.test(trimmed)) {
    return "รหัสห้องใช้ได้เฉพาะ อักษรอังกฤษ ตัวเลข _ - (ยาว 2-20)";
  }
  if (RESERVED_ROOM_CODES.includes(trimmed)) return `"${trimmed}" เป็นรหัสห้องของระบบ ใช้ซ้ำไม่ได้`;
  if (ROOM_OPTIONS.some((r) => r.code === trimmed)) return `"${trimmed}" เป็นรหัสห้องเดิมที่มีอยู่แล้ว`;
  if (getCustomRoom(trimmed)) return `มีห้อง "${trimmed}" อยู่แล้ว`;
  return null;
}

/** เพิ่มห้อง custom — ตรวจรหัสซ้ำก่อน (set ทับตาม key จึงต้องกันเอง) */
export async function addCustomRoom(code: string, label: string, requireMember: boolean): Promise<boolean> {
  const err = validateRoomCode(code);
  if (err) {
    showToast(`⚠️ ${err}`);
    return false;
  }
  const finalLabel = label.trim().slice(0, 30) || code.trim();
  try {
    await set(ref(db, `${CUSTOM_ROOMS_PATH}/${code.trim()}`), {
      label: finalLabel,
      requireMember,
    });
    showToast(`✅ เพิ่มห้อง "${finalLabel}" แล้ว — เลือกได้เลยทันที`);
    return true;
  } catch (e) {
    console.error("[CustomRooms] Add error:", e);
    showToast("❌ เพิ่มห้องไม่สำเร็จ");
    return false;
  }
}

/** ลบห้อง custom ออกจากลิสต์ — ไม่แตะข้อมูลห้อง (rooms/{code}) และ permission
 *  รายห้องที่ตั้งไว้ (ผูก roomId — ถ้าเพิ่มรหัสเดิมกลับมา สิทธิ์เดิมกลับมาด้วย) */
export async function deleteCustomRoom(code: string): Promise<void> {
  try {
    await remove(ref(db, `${CUSTOM_ROOMS_PATH}/${code}`));
    showToast(`🗑 ลบห้อง "${code}" ออกจากลิสต์แล้ว`);
  } catch (e) {
    console.error("[CustomRooms] Delete error:", e);
    showToast("❌ ลบห้องไม่สำเร็จ");
  }
}

/** แก้ไขห้อง (ชื่อแสดง / บังคับเลือกชื่อสมาชิก) — code แก้ไม่ได้
 *  ห้องเดิมของระบบแก้ "ชื่อแสดง" ได้ (สร้าง override ที่ settings/customRooms/{code}) */
export async function updateCustomRoom(
  code: string,
  patch: { label?: string; requireMember?: boolean },
): Promise<boolean> {
  const isDefault = ROOM_OPTIONS.some((d) => d.code === code);
  const cur = getCustomRoom(code);
  if (!cur && !isDefault) {
    showToast(`⚠️ ไม่พบห้อง "${code}"`);
    return false;
  }
  if (patch.requireMember !== undefined && isDefault) {
    showToast("⚠️ ห้องเดิมของระบบสลับ 'บังคับเลือกชื่อ' ไม่ได้ (ผูกกับระบบสิทธิ์)");
    return false;
  }
  const fields: Partial<CustomRoom> = {};
  if (patch.label !== undefined) {
    const finalLabel = patch.label.trim().slice(0, 30);
    if (!finalLabel) {
      showToast("⚠️ ชื่อห้องห้ามว่าง");
      return false;
    }
    fields.label = finalLabel;
  }
  if (patch.requireMember !== undefined) fields.requireMember = patch.requireMember;
  if (Object.keys(fields).length === 0) return false;
  try {
    await update(ref(db, `${CUSTOM_ROOMS_PATH}/${code}`), fields);
    showToast(`✏️ แก้ไขห้อง "${fields.label ?? cur?.label ?? code}" แล้ว`);
    return true;
  } catch (e) {
    console.error("[CustomRooms] Update error:", e);
    showToast("❌ แก้ไขห้องไม่สำเร็จ");
    return false;
  }
}

/** ซ่อน (ลบ) ห้องเดิมของระบบ — แค่ override deleted:true โดยข้อมูลห้อง/สิทธิ์รายห้องยังอยู่
 *  กู้คืนได้จากหัวข้อ "ห้องที่ซ่อน" ในหน้า 🏢 ห้อง */
export async function hideDefaultRoom(code: string): Promise<void> {
  try {
    await update(ref(db, `${CUSTOM_ROOMS_PATH}/${code}`), { deleted: true });
    showToast(`🗑 ซ่อนห้อง "${code}" แล้ว — กู้คืนได้จากหัวข้อ "ห้องที่ซ่อน"`);
  } catch (e) {
    console.error("[CustomRooms] Hide error:", e);
    showToast("❌ ซ่อนห้องไม่สำเร็จ");
  }
}

/** กู้คืนห้องเดิมที่ถูกซ่อน (ถอด flag deleted — ชื่อ override ที่เคยแก้ยังอยู่) */
export async function restoreDefaultRoom(code: string): Promise<void> {
  try {
    await update(ref(db, `${CUSTOM_ROOMS_PATH}/${code}`), { deleted: null });
    showToast(`♻️ กู้คืนห้อง "${code}" แล้ว`);
  } catch (e) {
    console.error("[CustomRooms] Restore error:", e);
    showToast("❌ กู้คืนห้องไม่สำเร็จ");
  }
}

// ── ล็อคห้อง (settings/roomLocks/{code}=true — ล็อคได้ทุกห้อง ทั้งเดิมและ custom) ──

const ROOM_LOCKS_PATH = "settings/roomLocks";

let locksCache: Record<string, boolean> = {};
let locksListenerRef: ReturnType<typeof ref> | null = null;
let locksRetryTimer: ReturnType<typeof setTimeout> | null = null;
let locksRetryCount = 0;
const lockSubscribers = new Set<() => void>();

/** เริ่มฟัง settings/roomLocks (คู่กันกับ customRooms listener) */
export function initRoomLocksListener(): void {
  if (locksListenerRef || locksRetryTimer) return;
  attachLocks();
}

function attachLocks(): void {
  locksListenerRef = ref(db, ROOM_LOCKS_PATH);
  onValue(
    locksListenerRef,
    (snap) => {
      const raw = (snap.val() as Record<string, unknown> | null) ?? {};
      locksCache = Object.fromEntries(
        Object.entries(raw).filter(([, v]) => v === true).map(([code]) => [code, true]),
      );
      locksRetryCount = 0;
      for (const cb of lockSubscribers) cb();
    },
    (err) => {
      console.error("[RoomLocks] Listener error:", err);
      scheduleLocksRetry();
    },
  );
}

function scheduleLocksRetry(): void {
  if (locksRetryTimer) return;
  if (locksListenerRef) {
    off(locksListenerRef);
    locksListenerRef = null;
  }
  const delay = Math.min(1000 * 2 ** locksRetryCount, 15000);
  locksRetryCount++;
  locksRetryTimer = setTimeout(() => {
    locksRetryTimer = null;
    attachLocks();
  }, delay);
}

/** สมัครรับ event ตอนสถานะล็อคเปลี่ยน */
export function onRoomLocksChanged(cb: () => void): () => void {
  lockSubscribers.add(cb);
  return () => lockSubscribers.delete(cb);
}

/** ห้องนี้ถูกล็อคอยู่ไหม */
export function isRoomLocked(code: string): boolean {
  return locksCache[code] === true;
}

/** ล็อค/ปลดล็อคห้อง — ล็อคแล้วทุกคน join ไม่ได้ (รวม super admin — ปลดล็อคก่อนเข้า) */
export async function setRoomLock(code: string, locked: boolean): Promise<void> {
  try {
    if (locked) await set(ref(db, `${ROOM_LOCKS_PATH}/${code}`), true);
    else await remove(ref(db, `${ROOM_LOCKS_PATH}/${code}`));
    showToast(locked ? `🔒 ล็อคห้อง "${code}" แล้ว — ไม่มีใคร join ได้จนกว่าจะปลดล็อค` : `🔓 ปลดล็อคห้อง "${code}" แล้ว`);
  } catch (e) {
    console.error("[RoomLocks] Set error:", e);
    showToast("❌ ตั้งค่าล็อคห้องไม่สำเร็จ");
  }
}

// ── ลำดับห้อง (settings/roomOrder = [code, ...] — ลากสลับใน sidebar back-office) ──

const ROOM_ORDER_PATH = "settings/roomOrder";

let orderCache: string[] = [];
let orderListenerRef: ReturnType<typeof ref> | null = null;
let orderRetryTimer: ReturnType<typeof setTimeout> | null = null;
let orderRetryCount = 0;
const orderSubscribers = new Set<() => void>();

/** เริ่มฟัง settings/roomOrder (คู่กับ listener อื่น — เรียกตอน app init) */
export function initRoomOrderListener(): void {
  if (orderListenerRef || orderRetryTimer) return;
  attachOrder();
}

function attachOrder(): void {
  orderListenerRef = ref(db, ROOM_ORDER_PATH);
  onValue(
    orderListenerRef,
    (snap) => {
      const raw = snap.val();
      orderCache =
        Array.isArray(raw) && raw.every((c) => typeof c === "string") ? (raw as string[]) : [];
      orderRetryCount = 0;
      for (const cb of orderSubscribers) cb();
    },
    (err) => {
      console.error("[RoomOrder] Listener error:", err);
      scheduleOrderRetry();
    },
  );
}

function scheduleOrderRetry(): void {
  if (orderRetryTimer) return;
  if (orderListenerRef) {
    off(orderListenerRef);
    orderListenerRef = null;
  }
  const delay = Math.min(1000 * 2 ** orderRetryCount, 15000);
  orderRetryCount++;
  orderRetryTimer = setTimeout(() => {
    orderRetryTimer = null;
    attachOrder();
  }, delay);
}

/** สมัครรับ event ตอนลำดับห้องเปลี่ยน */
export function onRoomOrderChanged(cb: () => void): () => void {
  orderSubscribers.add(cb);
  return () => orderSubscribers.delete(cb);
}

/** ลำดับห้องที่เก็บอยู่ (สำเนา) */
export function getRoomOrder(): string[] {
  return [...orderCache];
}

/** บันทึกลำดับห้อง (array ของ code ทุกห้องตามลำดับที่ต้องการ) */
export async function saveRoomOrder(codes: string[]): Promise<void> {
  try {
    await set(ref(db, ROOM_ORDER_PATH), codes);
    showToast("↕️ บันทึกลำดับห้องแล้ว");
  } catch (e) {
    console.error("[RoomOrder] Save error:", e);
    showToast("❌ บันทึกลำดับห้องไม่สำเร็จ");
  }
}

/** เรียงห้องตามลำดับที่เก็บ — ห้องที่ไม่อยู่ในลำดับ (ห้องใหม่/ยังไม่เคยจัด) ต่อท้าย
 *  ตามลำดับเดิม (sort เสถียร) — ใช้ทั้ง sidebar, dropdown หน้าแรก, Room Selector */
export function orderManagedRooms<T extends { code: string }>(rooms: T[]): T[] {
  if (orderCache.length === 0) return rooms;
  const idx = new Map(orderCache.map((c, i) => [c, i]));
  return [...rooms].sort((a, b) => {
    const ia = idx.get(a.code);
    const ib = idx.get(b.code);
    if (ia === undefined && ib === undefined) return 0;
    if (ia === undefined) return 1;
    if (ib === undefined) return -1;
    return ia - ib;
  });
}

/**
 * เติม/ถอด option ของห้อง custom ใน <select> ห้อง (หน้าแรก) — ไม่แตะ option เดิม
 * (รวม #admin-room-option ที่ซ่อน/แสดงตามชื่อผู้ใช้) และคงการเลือกปัจจุบันไว้
 */
export function syncRoomSelect(select: HTMLSelectElement, rooms: CustomRoom[]): void {
  const prev = select.value;
  select.querySelectorAll("option[data-custom-room]").forEach((o) => o.remove());
  const anchor = select.querySelector<HTMLOptionElement>("#admin-room-option");
  for (const r of rooms) {
    const opt = document.createElement("option");
    opt.value = r.code;
    opt.textContent = r.label;
    opt.dataset.customRoom = "1";
    if (anchor) select.insertBefore(opt, anchor);
    else select.appendChild(opt);
  }
  // override ของห้องเดิม: ซ่อน option ที่ถูกลบ + ใช้ชื่อที่แก้ไว้ (ครอบทั้ง option เดิมและ custom)
  for (const opt of Array.from(select.querySelectorAll("option"))) {
    const code = opt.value;
    if (!code || code === "admin") continue;
    const ov = roomsCache[code];
    opt.hidden = ov?.deleted === true;
    if (ov?.label) opt.textContent = ov.label;
  }
  // คง selection เดิมถ้ายังมีอยู่ (custom ที่ถูกลบ → กลับไป "-- เลือกห้อง --")
  const codes = new Set([...select.options].filter((o) => !o.hidden).map((o) => o.value));
  select.value = prev && codes.has(prev) ? prev : "";
}
