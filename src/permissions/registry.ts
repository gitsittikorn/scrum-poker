/**
 * ============================================================
 * 📋 Permission Registry — Single Source of Truth ของทุก action
 * ============================================================
 * Default template ทุกตัว "ถอดจากพฤติกรรมเดิมจริง" ใน source code ก่อนมีระบบนี้
 * (audit รอบ 2026-11-28 — อ้างอิงไฟล์/ฟังก์ชันในแต่ละ entry):
 *
 *  - isRoomAdmin() = PO (role po/admin) + deputy (Dev Cing ตาม constants.ts)
 *    → default ของ action ที่เดิม gate ด้วย isRoomAdmin คือ "po เท่านั้น"
 *    (สิทธิ์ deputy เดิมย้ายเข้าระบบใหม่ผ่าน accessRole/legacy cutover — ดู session.ts)
 *  - action ที่เดิมไม่มี gate (ทุกคนใช้ได้) → default = true ทุก role
 *  - vote ทั้งสองแบบ: ทุก role โหวตได้ตามเดิม (PO โหวตได้ด้วย — กลุ่ม "team")
 *    และถูก mark เป็น actualRoleOnly: access role ไม่มีสิทธิ์ให้/ตัดสิทธิ์โหวต
 *    (เฉพาะ individual override เท่านั้นที่จำกัดได้ — ตาม spec)
 *
 * Action ที่ "ไม่สร้าง permission key" (แยกไว้ตามเหตุผล — ห้ามสร้าง feature
 * ใหม่เพียงเพื่อให้ registry ครบ):
 *  - room_create: ห้องถูกสร้างอัตโนมัติตอน join (room.ts doJoinRoom) — automatic
 *    internal operation ไม่ใช่ user action ที่มีปุ่ม
 *  - speaker_pick: การเลือกลำโพงเป็น internal step ของ reveal (pickSpeakers)
 *    ไม่มี UI/action อิสระ — ผู้มีสิทธิ์ voting_reveal ได้ internal operations ครบ
 *  - settings_custom_cards / การ์ด custom + auto-unlock permission lock:
 *    เป็นสิทธิ์ของ super admin (ระบบแยก — ผ่าน admin room เท่านั้น) ไม่ผ่านระบบนี้
 *  - dark/light mode, local mute, keyboard shortcut config, leave room ของตัวเอง:
 *    local preference ไม่ใช่ room action
 */
import type { PermissionCategory, PermissionKey, TemplateRole } from "./types";

export interface PermissionEntry {
  key: PermissionKey;
  category: PermissionCategory;
  /** ชื่อแสดงใน UI (ภาษาไทย) */
  name: string;
  /** คำอธิบายสั้น */
  description: string;
  /** action ของโหวต — resolve ใช้ actual role template เป็นฐานเสมอ
   *  (Dev ที่ใช้ access PO ก็ยังโหวตในฐานะ Dev; override ราย action จำกัดได้) */
  actualRoleOnly?: boolean;
  /** Audited default ต่อ role — ตรงกับพฤติกรรมก่อนมีระบบ permission */
  default: Record<TemplateRole, boolean>;
}

export const TEMPLATE_ROLES: TemplateRole[] = ["po", "dev", "qa", "ux"];

export const CATEGORY_LABELS: Record<PermissionCategory, string> = {
  poker: "🃏 Poker & Voting",
  clickup: "🔗 ClickUp",
  grooming: "🧭 Grooming",
  room: "🚪 Room Management",
  settings: "⚙️ Room Settings",
  chat: "💬 Chat & Reactions",
  sound: "🔊 Sound",
  wheel: "🎡 Wheel",
  speaker: "🎤 Speaker Rotation",
};

/** ลำดับ category ตามลำดับใน registry */
export const CATEGORY_ORDER: PermissionCategory[] = [
  "poker",
  "clickup",
  "grooming",
  "room",
  "settings",
  "chat",
  "sound",
  "wheel",
  "speaker",
];

const ALL = (): Record<TemplateRole, boolean> => ({ po: true, dev: true, qa: true, ux: true });
const PO_ONLY = (): Record<TemplateRole, boolean> => ({ po: true, dev: false, qa: false, ux: false });

/**
 * Registry ทั้งหมด — เพิ่ม action ใหม่ = เพิ่ม 1 entry ตรงนี้
 * (แล้ว key ใหม่จะถูก TypeScript enforce ที่ PermissionKey union ใน types.ts)
 */
export const PERMISSION_REGISTRY: PermissionEntry[] = [
  // ── Poker & Voting (voting.ts) ──
  {
    key: "voting_vote",
    category: "poker",
    name: "โหวตการ์ด point",
    description: "กดการ์ด point เพื่อโหวต (จัดกลุ่ม/คำนวณตาม actual role เสมอ)",
    actualRoleOnly: true,
    default: ALL(),
  },
  {
    key: "voting_custom_vote",
    category: "poker",
    name: "โหวตค่ากำหนดเอง (Custom)",
    description: "พิมพ์ point เองในการ์ด Custom (จัดกลุ่มตาม actual role เสมอ)",
    actualRoleOnly: true,
    default: ALL(),
  },
  {
    key: "voting_reveal",
    category: "poker",
    name: "Reveal ผลโหวต",
    description: "เปิดเผยคะแนน + ล็อครอบ + เลือกลำโพง + เริ่ม auto-unlock",
    default: PO_ONLY(),
  },
  {
    key: "voting_reset",
    category: "poker",
    name: "Reset รอบโหวต",
    description: "ล้างคะแนนทุกคน + ปลดล็อค + ล้างลำโพง (ปุ่ม 🔄 Reset)",
    default: PO_ONLY(),
  },
  {
    key: "voting_unlock",
    category: "poker",
    name: "Unlock ก่อนครบเวลา",
    description: "สลายล็อคก่อน auto-unlock ครบ countdown (ปุ่ม 🔓)",
    default: PO_ONLY(),
  },

  // ── ClickUp Integration (clickup.ts) ──
  {
    key: "clickup_fetch_task",
    category: "clickup",
    name: "ดึง Task จาก ClickUp",
    description: "วางลิงก์แล้วกด \"ดึง Task\" ตั้ง task ปัจจุบันของห้อง",
    default: PO_ONLY(),
  },
  {
    key: "clickup_clear_task",
    category: "clickup",
    name: "เคลียร์ Task ปัจจุบัน",
    description: "กด ✕ ล้าง task + reset รอบโหวตทั้งห้อง",
    default: PO_ONLY(),
  },
  {
    key: "clickup_save_points",
    category: "clickup",
    name: "บันทึก Point ลง ClickUp",
    description: "บันทึก point/custom field + comment + tag ลงการ์ด (groom/pre)",
    default: PO_ONLY(),
  },
  {
    key: "clickup_regroom_task",
    category: "clickup",
    name: "นำ Task เก่ามา Groom ใหม่",
    description: "ปุ่ม \"นำมา Groom ใหม่\" ในหน้า History — re-resolve task เก่า",
    default: PO_ONLY(),
  },
  {
    key: "clickup_view_history",
    category: "clickup",
    name: "ดูประวัติ Task",
    description: "เปิด modal 🕘 History (ดูได้ทุกคนตามเดิม)",
    default: ALL(),
  },
  {
    key: "clickup_clear_history",
    category: "clickup",
    name: "ล้างประวัติ Task ทั้งหมด",
    description: "ปุ่ม 🗑 ล้างรายการ history ของห้อง (ลบไม่ได้คืน)",
    default: PO_ONLY(),
  },

  // ── Grooming Controls (clickup.ts) ──
  {
    key: "grooming_change_mode",
    category: "grooming",
    name: "สลับโหมด Groom / Pre-Groom",
    description: "toggle โหมดห้องบน banner ClickUp",
    default: PO_ONLY(),
  },
  {
    key: "grooming_no_need_task",
    category: "grooming",
    name: "Groom ไม่มี Task",
    description: "ซ่อนแถบเตือนให้ดึง task (sync ทั้งห้อง)",
    default: PO_ONLY(),
  },
  {
    key: "grooming_no_need_test",
    category: "grooming",
    name: "No Need Test (ตัด QA)",
    description: "ล็อคการ์ด QA + เคลียร์ point QA + ติด tag \"no need test\" ตอนบันทึก",
    default: PO_ONLY(),
  },
  {
    key: "grooming_no_need_dev",
    category: "grooming",
    name: "No Need Dev (ตัด Dev)",
    description: "ล็อคการ์ด Dev + เคลียร์ point Dev (ไม่ติด tag — comment อย่างเดียว)",
    default: PO_ONLY(),
  },
  {
    key: "grooming_no_need_ux",
    category: "grooming",
    name: "No Need UX/UI (ตัด UX)",
    description: "ล็อคการ์ด UX/UI + เคลียร์ point (ไม่มีผลกับ ClickUp)",
    default: PO_ONLY(),
  },
  {
    key: "grooming_hot_fix",
    category: "grooming",
    name: "Hot Fix",
    description: "ตอนบันทึก point ให้ติด tag \"hot fix\" บนการ์ด ClickUp",
    default: PO_ONLY(),
  },

  // ── Room Management (voting.ts / room.ts) ──
  {
    key: "room_kick_member",
    category: "room",
    name: "เตะสมาชิกออกจากห้อง",
    description: "ปุ่ม 🥾 บนการ์ดสมาชิก (เฉพาะคนอื่น — ตัวเองใช้ปุ่มออกจากห้อง)",
    default: PO_ONLY(),
  },
  {
    key: "room_delete",
    category: "room",
    name: "ล้างห้อง (Delete Room)",
    description: "ลบข้อมูลห้องทั้งหมด + เตะทุกคนออก (bottom bar + settings)",
    default: PO_ONLY(),
  },

  // ── Room Settings (ui.ts saveSettings/openSettings) ──
  {
    key: "settings_auto_unlock",
    category: "settings",
    name: "ตั้งค่า Auto-unlock",
    description: "แก้วินาที auto-unlock ใน settings (ยังถูกล็อกซ้อนโดย super admin ได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_poker",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ Poker",
    description: "toggle ฟีเจอร์ poker ของห้อง (super admin ล็อกได้ — admin only badge)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_chat",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ Chat",
    description: "toggle ฟีเจอร์ chat ของห้อง (super admin ล็อกได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_reaction",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ React",
    description: "toggle ฟีเจอร์ floating reaction ของห้อง (super admin ล็อกได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_sound",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ Sound",
    description: "toggle ฟีเจอร์ sound board ของห้อง (super admin ล็อกได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_wheel",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ Wheel",
    description: "toggle ปุ่มกงล้อในห้อง poker (super admin ล็อกได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_speaker_rotation",
    category: "settings",
    name: "เปิด/ปิด Speaker Rotation",
    description: "toggle การหมุนเวียนผู้พูดแบบถ่วงน้ำหนัก (super admin ล็อกได้)",
    default: PO_ONLY(),
  },
  {
    key: "settings_toggle_clickup",
    category: "settings",
    name: "เปิด/ปิดฟีเจอร์ ClickUp",
    description: "toggle banner ClickUp ของห้อง (super admin ล็อกได้)",
    default: PO_ONLY(),
  },

  // ── Chat & Reactions (chat.ts / reactions.ts) ──
  {
    key: "chat_read",
    category: "chat",
    name: "อ่านแชท",
    description: "เปิดแผงแชท + รับข้อคาม real-time (⚠️ UI restriction — Firebase ยังอ่านตรงได้)",
    default: ALL(),
  },
  {
    key: "chat_send",
    category: "chat",
    name: "ส่งข้อความแชท",
    description: "พิมพ์ส่งข้อความ + reply/quote + typing indicator",
    default: ALL(),
  },
  {
    key: "reaction_message",
    category: "chat",
    name: "React บนข้อความ",
    description: "กด react emoji บน bubble แชท (toggle on/off)",
    default: ALL(),
  },
  {
    key: "reaction_live",
    category: "chat",
    name: "Floating Reaction",
    description: "ส่ง emoji ลอยจาก bottom bar ให้ทั้งห้องเห็น",
    default: ALL(),
  },

  // ── Sound (sounds.ts) ──
  {
    key: "sound_send",
    category: "sound",
    name: "ส่งเสียง (Sound Board)",
    description: "เล่น + broadcast เสียงจาก sound picker / keyboard shortcut",
    default: ALL(),
  },

  // ── Wheel (wheel.ts — เดิมไม่มี gate: ทุกคนในห้องใช้ได้) ──
  {
    key: "wheel_spin",
    category: "wheel",
    name: "หมุนกงล้อ",
    description: "กดหมุนสุ่มชื่อ (เดิมทุกคนหมุนได้)",
    default: ALL(),
  },
  {
    key: "wheel_shuffle",
    category: "wheel",
    name: "สุ่มลำดับรายชื่อ (Shuffle)",
    description: "สลับลำดับ entries บนกงล้อ",
    default: ALL(),
  },
  {
    key: "wheel_add_entry",
    category: "wheel",
    name: "เพิ่มรายชื่อเข้ากงล้อ",
    description: "พิมพ์ชื่อเพิ่มเข้า entries ของห้อง",
    default: ALL(),
  },
  {
    key: "wheel_reset",
    category: "wheel",
    name: "รีเซ็ตรายชื่อกงล้อ",
    description: "โหลดรายชื่อสมาชิกในห้องกลับมาใหม่",
    default: ALL(),
  },
  {
    key: "wheel_clear",
    category: "wheel",
    name: "ล้างรายชื่อกงล้อ",
    description: "ล้าง entries + ประวัติการหมุนของห้อง",
    default: ALL(),
  },

  // ── Speaker Rotation (voting.ts) ──
  {
    key: "speaker_clear_counts",
    category: "speaker",
    name: "ล้างตัวนับพูด",
    description: "รีเซ็ตตัวนับ 🎤 ทุกคนเป็น 0 (เริ่มรอบ rotation ใหม่)",
    default: PO_ONLY(),
  },
];

/** Lookup map — key → entry (build ครั้งเดียว) */
export const PERMISSION_ENTRIES: ReadonlyMap<PermissionKey, PermissionEntry> = new Map(
  PERMISSION_REGISTRY.map((e) => [e.key, e]),
);

export const PERMISSION_KEYS: PermissionKey[] = PERMISSION_REGISTRY.map((e) => e.key);

/** ปรับ actual role → template role ที่ใช้ lookup
 *  - "admin" (super admin join ห้อง poker ด้วย role admin) → ใช้ template "po"
 *    ตามพฤติกรรมเดิมของ isPO() (role po หรือ admin)
 *  - role อื่นที่ไม่รู้จัก → null = fail closed (deny ทุกอย่าง ไม่ grant เพิ่ม) */
export function normalizeTemplateRole(actualRole: string | null | undefined): TemplateRole | null {
  if (actualRole === "po" || actualRole === "admin") return "po";
  if (actualRole === "dev" || actualRole === "qa" || actualRole === "ux") return actualRole;
  return null;
}

/** ตรวจว่าเป็น access role ที่รองรับ (ใช้ validate ค่าจาก DB/UI) */
export function isValidAccessRole(v: unknown): v is import("./types").AccessRoleValue {
  return v === "po" || v === "dev" || v === "qa" || v === "ux" || v === "actual";
}
