/**
 * ============================================================
 * 🛡️ Member Permission Management — Type Definitions
 * ============================================================
 * แยก Actual Role (po/dev/qa/ux — ใช้กับการจัดกลุ่มโหวต/คะแนน/ClickUp)
 * ออกจาก Access Role (permission template เท่านั้น — ไม่แตะ business logic)
 *
 * Data model อยู่ที่ Firebase:
 *   admin/rolePermissions/{po|dev|qa|ux}/{permissionKey} = boolean
 *   admin/memberPermissions/{memberId}/
 *     accessRole — "po"|"dev"|"qa"|"ux"|"actual" (ไม่มี = ตาม actual role)
 *     global/{permissionKey} = boolean (explicit override เท่านั้น)
 *     rooms/{roomId}/accessRole + rooms/{roomId}/overrides/{permissionKey}
 *     updatedAt / updatedBy / schemaVersion
 *   admin/permissionAuditLogs/{pushId} (Round 2)
 *
 * ไฟล์นี้เป็น pure types — ห้าม import runtime module (กัน cycle)
 */
import type { MemberRole } from "../types";

/** Permission key ทั้งหมด — single source of truth อยู่ที่ registry.ts */
export type PermissionKey =
  // Poker & Voting
  | "voting_vote"
  | "voting_custom_vote"
  | "voting_reveal"
  | "voting_reset"
  | "voting_unlock"
  // ClickUp Integration
  | "clickup_fetch_task"
  | "clickup_clear_task"
  | "clickup_save_points"
  | "clickup_regroom_task"
  | "clickup_view_history"
  | "clickup_clear_history"
  // Grooming Controls
  | "grooming_change_mode"
  | "grooming_no_need_task"
  | "grooming_no_need_test"
  | "grooming_no_need_dev"
  | "grooming_no_need_ux"
  | "grooming_hot_fix"
  // Room Management
  | "room_kick_member"
  | "room_delete"
  // Room Settings (settings modal — ส่วนของ admin ห้อง)
  | "settings_auto_unlock"
  | "settings_toggle_poker"
  | "settings_toggle_chat"
  | "settings_toggle_reaction"
  | "settings_toggle_sound"
  | "settings_toggle_wheel"
  | "settings_toggle_speaker_rotation"
  | "settings_toggle_clickup"
  // Chat & Reactions
  | "chat_read"
  | "chat_send"
  | "reaction_message"
  | "reaction_live"
  // Sound
  | "sound_send"
  // Wheel
  | "wheel_spin"
  | "wheel_shuffle"
  | "wheel_add_entry"
  | "wheel_reset"
  | "wheel_clear"
  // Speaker Rotation
  | "speaker_clear_counts";

/** หมวดหมู่ของ permission — ใช้จัดกลุ่มใน UI + registry */
export type PermissionCategory =
  | "poker"
  | "clickup"
  | "grooming"
  | "room"
  | "settings"
  | "chat"
  | "sound"
  | "wheel"
  | "speaker";

/** Role ที่มี permission template (actual role ของ poker)
 *  ⚠️ "admin" (super admin) ไม่อยู่ที่นี่ — super admin เป็นระบบแยก
 *  ถ้า super admin join ห้อง poker ด้วย role po ก็ใช้ template po */
export type TemplateRole = Exclude<MemberRole, "mk" | "team">; // "po" | "dev" | "qa" | "ux"

/** ค่า Access Role ที่ตั้งได้ — "actual" = ใช้ template ตาม actual role โดยเฉพาะ
 *  (ต่างจาก "ไม่มีค่า" = สืบทอด ดู resolver.ts) */
export type AccessRoleValue = TemplateRole | "actual";

/** Explicit override: true = allow, false = deny
 *  ไม่มี key ใน map = Inherit — เก็บเฉพาะ explicit overrides เท่านั้น
 *  ⚠️ อ่านค่าห้ามใช้ `|| default` (false จะโดนแทน) — ใช้ nullish/undefined check */
export type PermissionMap = Partial<Record<PermissionKey, boolean>>;

/** Template ต่อ role — เก็บเฉพาะค่าที่แตกต่างจาก audited default (sparse) */
export type RoleTemplates = Partial<Record<TemplateRole, PermissionMap>>;

/** สถานะของ override ใน UI: inherit = ไม่มี explicit override */
export type OverrideState = "inherit" | "allow" | "deny";

/** การตั้งค่า permission ของสมาชิกรายห้อง */
export interface RoomPermissionConfig {
  /** "actual" = ใช้ actual role โดยเฉพาะ (ไม่สืบทอด global access role)
   *  ไม่มี field = สืบทอด global access role */
  accessRole?: AccessRoleValue;
  overrides?: PermissionMap;
}

/** Permission profile ของสมาชิก 1 คน (memberId = push key ของ members/)
 *  ทุก field optional — profile ว่าง/ไม่มีเลย = ใช้ actual role template ตาม default */
export interface MemberPermissionProfile {
  /** Global access role — ไม่มี = ตาม actual role */
  accessRole?: AccessRoleValue;
  /** Global explicit action overrides */
  global?: PermissionMap;
  /** Per-room config — key = room ID จริง (Kitsune/Phoenix/...) */
  rooms?: Record<string, RoomPermissionConfig>;
  updatedAt?: number;
  updatedBy?: string;
  schemaVersion?: number;
}

/** ที่มาของผล permission — แสดงใน UI + audit
 *  ระดับ template (3 ตัวท้าย) รายงาน "ระดับที่เลือก template" — audited default
 *  เป็น base ของ template ทุก role (DB เก็บเฉพาะค่าที่แก้ทับ) · "registry_default"
 *  เหลือใช้เฉพาะกรณี fail-closed (unknown key / role ไม่รู้จัก) */
export type PermissionSource =
  | "room_override" // Per-Room Action Override
  | "global_override" // Global Action Override
  | "room_access_role" // Per-Room Access Role Template
  | "global_access_role" // Global Access Role Template
  | "actual_role" // Actual Role Template
  | "registry_default"; // Fail-closed fallback (unknown key/role → deny)

/** ผลการ resolve permission 1 action */
export interface PermissionResolution {
  allowed: boolean;
  source: PermissionSource;
  /** explicit override ที่ถูกใช้ (null = มาจาก template/default) */
  override: "allow" | "deny" | null;
  /** ผลจาก template role ไหน (ใช้ทำ tooltip/debug) */
  templateRole: TemplateRole | null;
}

/** สถานะการโหลด permission จาก Firebase
 *  - "loading"     = snapshot แรกยังไม่มา
 *  - "ready"       = โหลดสำเร็จ (มีหรือไม่มี config ก็ตาม — absent = default)
 *  - "error"       = listener โดน error (network/rules) → resolve แบบ fail-closed
 *    (ใช้ audited default ของ role เท่านั้น — ไม่มีทาง grant สิทธิ์เกิน default) */
export type PermissionLoadStatus = "loading" | "ready" | "error";

/** Input ของ pure resolver — ทุกอย่างส่งเข้ามาเป็นค่า (unit-test ง่าย ไม่พึ่ง Firebase) */
export interface PermissionResolveInput {
  key: PermissionKey;
  /** actual role จาก join form / room user record ("po"|"dev"|"qa"|"ux"|"admin") */
  actualRole: string | null;
  /** ห้องปัจจุบัน (room ID จริง เช่น "Kitsune") — null = ไม่มี context ห้อง */
  roomId: string | null;
  /** profile ของสมาชิก (null = ยังไม่เคยตั้งค่า → ใช้ actual role template) */
  profile: MemberPermissionProfile | null;
  /** template ที่ super admin แก้ผ่าน DB (sparse — เฉพาะค่าที่ต่างจาก default) */
  templates: RoleTemplates | null;
}

/** ── Audit log (Round 2 — ประกาศ type ไว้ให้ store/UI ใช้ต่อ) ── */
export type PermissionAuditAction =
  | "create_profile"
  | "update_global_access_role"
  | "update_room_access_role"
  | "update_global_override"
  | "update_room_override"
  | "reset_overrides"
  | "update_role_template"
  | "restore_default_templates"
  | "delete_profile"
  | "legacy_deputy_migration";

export interface PermissionAuditLog {
  timestamp: number;
  /** uid ของผู้แก้ (anonymous session — ไม่ใช่หลักฐานยืนยันตัวบุคคล) */
  actorUid: string;
  actorName: string;
  targetMemberId: string;
  targetMemberName: string;
  action: PermissionAuditAction;
  scope: "global" | "room";
  roomId?: string | null;
  permissionKey?: PermissionKey | null;
  previousValue?: unknown;
  newValue?: unknown;
  changeSetId: string;
  schemaVersion: number;
}
