import type { CardDef, MemberRole } from "./types";

/** Default poker-card grid — the 2×5 layout (10 slots) used when super admin has
 *  not yet configured custom cards (stored remotely at `settings/pokerCards`).
 *  Position matters: indices 0-4 = row 1, 5-9 = row 2. An empty `value` marks an
 *  unused slot (hidden in poker, keeps its grid position). Default seed:
 *  row 1 = 0.5,1,2,3,_ ; row 2 = 5,8,13,_,_ with time/size labels under each
 *  value (e.g. "2 ชั่วโมง", "แตกการ์ด"). Empty `label` = show value only. */
export const DEFAULT_POKER_CARDS: CardDef[] = [
  { value: "0.5", label: "2 ชั่วโมง" },
  { value: "1", label: "4 ชั่วโมง" },
  { value: "2", label: "1 วัน" },
  { value: "3", label: "1.5 วัน" },
  { value: "", label: "" },
  { value: "5", label: "2.5 วัน" },
  { value: "8", label: "4 วัน" },
  { value: "13", label: "แตกการ์ด" },
  { value: "", label: "" },
  { value: "", label: "" },
];

export const SUPER_ADMIN_NAME = "admin889";

/** Dev ที่ได้สิทธิ์ "ส่วนตั้งค่า" เดียวกับ PO (settings modal — req Dev Cing Permission)
 *  ระบุตัวตนด้วยชื่อจริงจาก member list (realName = identity เดียวกับที่ใช้ใน comment ClickUp
 *  เลือกจาก dropdown ที่กรองจาก member registry เท่านั้น) — ไม่ใช่ชื่อที่แสดง (display name)
 *  ที่พิมพ์เองได้ · uid = Firebase anonymous uid (คงที่ต่อเบราว์เซอร์) สำหรับล็อกแน่นอนยิ่งขึ้น
 *  (ใส่ uid ที่นี่แล้ว list ชื่อจะถูกข้าม) */
export const PO_DEPUTY_REAL_NAMES: string[] = ["Cing"];
/** เว้นว่าง = ยังไม่ล็อกตาม uid — ใช้การ match realName จากข้อบน */
export const PO_DEPUTY_UIDS: string[] = [];

/** ห้อง super admin console (ไม่ใช่ห้อง poker) — ไม่แสดงฟีเจอร์ ClickUp */
export const ADMIN_ROOM = "admin";

/** Bump = เคลียร์ localStorage room → ทุกคนกลับไปหน้าแรกกรอกใหม่ (รอบนี้: Member Permission Management — RBAC + Global/Per-Room Overrides + Deputy Migration + join เก็บ memberId) */
export const APP_VERSION = "2026-11-28-v1";

/** ห้องที่บังคับเลือก "ชื่อสำหรับระบุตัวตนใน ClickUp" ตอน join
 *  (Wheel/TQM1/TQM2/admin ใช้ฟอร์มเดิม — ไม่ต้องเลือก) */
export const REAL_NAME_ROOMS = ["Kitsune", "Phoenix", "UXUI", "Cold", "ColdJiab", "Raiju"];

/** ห้องจริงทั้งหมดที่ระบบรู้จัก (super admin panel + permission per-room ใช้ร่วมกัน)
 *  code = Firebase room ID จริง (ห้ามใช้ label เป็น key) */
export const ROOM_OPTIONS: { code: string; label: string }[] = [
  { code: "Kitsune", label: "🦊 Kitsune" },
  { code: "Phoenix", label: "🔥 Phoenix" },
  { code: "UXUI", label: "🎨 UX/UI" },
  { code: "Cold", label: "❄️ ห้องเย็น" },
  { code: "ColdJiab", label: "🧊 ห้องเย็นเจี๊ยบ" },
  { code: "Raiju", label: "⚡ Raiju" },
  { code: "TQM1", label: "🏢 TQM 1" },
  { code: "TQM2", label: "🏢 TQM 2" },
];

/** ลำดับคอลัมน์ใน super admin tab Member — เรียงตามตัวอักษร a-z ของ label
 *  (Dev, Monkey King, PO, QA, Team, UX/UI) โดย Dev ถูกยกไปแถวล่างด้วย CSS
 *  (.member-col--dev) กันแถวบนยาวเกิน —
 *  "mk" คือทีม Monkey King สำหรับ grouping ในห้อง Wheel เท่านั้น ไม่ใช่ role สำหรับ join/ClickUp
 *  "team" = ชื่อทีม (Kitsune/Phoenix/UX/UI/Monkey King) สำหรับหมุนเลือกทีมในห้อง Wheel */
export const MEMBER_ROLES: { code: MemberRole; label: string }[] = [
  { code: "dev", label: "👨‍💻 Dev" },
  { code: "mk", label: "🐵 Monkey King" },
  { code: "po", label: "📋 PO" },
  { code: "qa", label: "🐛 QA" },
  { code: "team", label: "🏷️ Team" },
  { code: "ux", label: "🎨 UX/UI" },
];

export const EMOJIS = [
  "😀", "😂", "🤣", "😊", "😅", "😎", "🤔", "😏", "🙄", "🥳", "🤩", "😤",
  "👍", "👎", "👊", "🤝", "👏", "✌️", "🤞", "👋",
  "❤️", "🔥", "💯", "⭐", "🎯", "✅", "❌", "🚀", "💡", "🏆", "🎉", "⚡",
  "👀", "🫡", "💪", "🤦", "🤷", "🙈", "💀", "🤖",
];

export interface SoundDef {
  file: string;
  label: string;
  emoji: string;
}

export const SOUNDS: SoundDef[] = [
  { file: "OMG.mp3", label: "OMG", emoji: "😱" },
  { file: "เกิดอะไรขึ้น.mp3", label: "เกิดอะไรขึ้น", emoji: "🤨" },
  { file: "แกไม่รอดแน่.mp3", label: "แกไม่รอด", emoji: "☠️" },
  { file: "ของขึ้น.mp3", label: "ของขึ้น", emoji: "🚀" },
  { file: "ของดี.mp3", label: "ของดี", emoji: "👍" },
  { file: "คิดได้อย่างไร.mp3", label: "คิดได้อย่างไร", emoji: "🤯" },
  { file: "จ้ะเอ๋.mp3", label: "จ้ะเอ๋", emoji: "👶" },
  { file: "เช็ดกระจก.mp3", label: "เช็ดกระจก", emoji: "🪟" },
  { file: "เด็กๆ.mp3", label: "เด็กๆ", emoji: "👶" },
  { file: "ตบมุข 1.mp3", label: "ตบมุข 1", emoji: "👋" },
  { file: "ตบมุข 2.mp3", label: "ตบมุข 2", emoji: "🤚" },
  { file: "ต่อเน็ต.mp3", label: "ต่อเน็ต", emoji: "🌐" },
  { file: "ทางของพี่.mp3", label: "ทางของพี่", emoji: "😎" },
  { file: "บุฟเฟ่.mp3", label: "บุฟเฟ่", emoji: "🍽️" },
  { file: "เบรกมุข.mp3", label: "เบรกมุข", emoji: "🛑" },
  { file: "ปรบมือ.mp3", label: "ปรบมือ", emoji: "👏" },
  { file: "ผิดอะไร.mp3", label: "ผิดอะไร", emoji: "❓" },
  { file: "มีกลิ่น.mp3", label: "มีกลิ่น", emoji: "👃" },
  { file: "มีอีกไหม.mp3", label: "มีอีกไหม", emoji: "👂" },
  { file: "ร่างกาย.mp3", label: "ร่างกาย", emoji: "💪" },
  { file: "เศร้า.mp3", label: "เศร้า", emoji: "😢" },
  { file: "เสียงอยู่ไส.mp3", label: "เสียงอยู่ไส", emoji: "🔊" },
  { file: "เสียงอยู่ไส 2.mp3", label: "เสียงอยู่ไส 2", emoji: "📢" },
  { file: "อย่าๆๆ.mp3", label: "อย่าๆๆ", emoji: "🙅" },
  { file: "อยากทำงาน.mp3", label: "อยากทำงาน", emoji: "💼" },
  { file: "อย่ามั่ว.mp3", label: "อย่ามั่ว", emoji: "🚫" },
  { file: "อย่าเสี่ยง.mp3", label: "อย่าเสี่ยง", emoji: "⚠️" },
  { file: "อยู่ไม่ไหว.mp3", label: "อยู่ไม่ไหว", emoji: "😩" },
  { file: "ไอ้สัส.mp3", label: "ไอ้สัส", emoji: "🤬" },
];

/** Notification sounds — เล่น local เมื่อมีคนเข้า/ออกห้อง.
 *  ไม่อยู่ใน SOUNDS list → ไม่โผล่ใน sound picker / keyboard shortcut / Firebase broadcast.
 *  ทุก client ตรวจจับเองจาก onValue แล้วเล่น local (ไม่ส่งผ่าน rooms/sounds). */
export const JOIN_SOUND_FILE = "in.mp3";
export const LEAVE_SOUND_FILE = "out.mp3";
/** ไฟล์เสียงที่ preload + decode เหมือน SOUNDS แต่ซ่อนจาก picker (ไม่มี emoji/label). */
export const NOTIFICATION_SOUNDS: string[] = [JOIN_SOUND_FILE, LEAVE_SOUND_FILE];

