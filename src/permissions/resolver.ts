/**
 * ============================================================
 * ⚖️ Permission Resolver — Pure function กลางของระบบสิทธิ์
 * ============================================================
 * รับทุกอย่างเป็นค่าเข้ามา (unit-test ได้ ไม่พึ่ง Firebase/DOM/state)
 *
 * ลำดับการ resolve (สูงสุดได้ก่อน — spec ROUND 1 §8):
 *   1. Per-Room Action Override     (rooms/{roomId}/overrides/{key})
 *   2. Global Action Override       (global/{key})
 *   3. Per-Room Access Role Template (rooms/{roomId}/accessRole → template)
 *      — "actual" = ใช้ actual role โดยเฉพาะ (ไม่สืบทอด global access role)
 *      — ไม่มีค่า = สืบทอด global access role
 *   4. Global Access Role Template  (accessRole)
 *   5. Actual Role Template         (role ที่ join — "admin" วัดเป็น po)
 *   6. Audited Registry Default     (ค่า default ที่ถอดจาก behavior เดิม)
 *
 *  Template lookup (ขั้น 3-5): ค่าจาก DB (admin/rolePermissions ที่ super admin
 *  แก้) ทับ audited default — ถ้า DB ไม่มีค่า key นั้นใช้ default และรายงาน
 *  source เป็น "registry_default"
 *
 * Vote (actualRoleOnly): ข้ามขั้น 3-4 — ใช้ actual role template เป็นฐานเสมอ
 * (Dev ที่ใช้ access PO ยังโหวตในฐานะ Dev; จำกัดได้ผ่าน override ราย action เท่านั้น)
 *
 * Fail-closed rules:
 *  - unknown permission key → deny
 *  - invalid access role / invalid override value (ไม่ใช่ boolean) → ถูกเพิกเฉย
 *    (กลายเป็น inherit / ใช้ actual role) — ค่า invalid ไม่มีทาง grant สิทธิ์เพิ่ม
 *  - actual role ไม่รู้จัก → deny ทุก action
 */
import { PERMISSION_ENTRIES, PERMISSION_REGISTRY, normalizeTemplateRole, isValidAccessRole } from "./registry";
import type {
  AccessRoleValue,
  MemberPermissionProfile,
  PermissionKey,
  PermissionResolution,
  PermissionResolveInput,
  PermissionSource,
  RoleTemplates,
  TemplateRole,
} from "./types";

const DENY: PermissionResolution = {
  allowed: false,
  source: "registry_default",
  override: null,
  templateRole: null,
};

/** อ่าน explicit override อย่างปลอดภัย — คืน undefined เมื่อไม่มี/ค่า invalid
 *  ⚠️ ห้ามใช้ `map[key] || fallback` เด็ดขาด — false จะโดนแทนด้วย fallback */
function readOverride(map: Record<string, unknown> | undefined, key: PermissionKey): boolean | undefined {
  const v = map?.[key];
  return typeof v === "boolean" ? v : undefined;
}

/** Access role ที่ resolve แล้ว + ระดับที่มาของมัน */
interface AccessRoleResolution {
  role: TemplateRole | null;
  /** ระดับที่ตัดสินว่าใช้ role ไหน — ใช้รายงาน source ของผลลัพธ์ */
  from: "room_access_role" | "global_access_role" | "actual_role";
}

/**
 * หา template role ตามลำดับ: room accessRole ("actual" = ใช้ actual ตามเฉพาะ)
 * → global accessRole (ไม่มี = actual) · ค่า invalid ถูกเพิกเฉยเหมือนไม่มีค่า
 * (อ่านเป็น unknown ก่อนเสมอ — DB เป็น untrusted ค่าแปลกปลอมต้อง fail-safe)
 */
export function resolveAccessRole(
  actualRole: TemplateRole | null,
  profile: MemberPermissionProfile | null,
  roomId: string | null,
): AccessRoleResolution {
  const actual = { role: actualRole, from: "actual_role" } as AccessRoleResolution;
  if (!profile) return actual;

  const roomCfg = roomId ? profile.rooms?.[roomId] : undefined;
  const roomAccess: unknown = roomCfg?.accessRole;
  if (roomAccess === "actual") {
    // Same as Actual Role ระดับห้อง — ใช้ actual role โดยเฉพาะ ไม่สืบทอด global
    return actual;
  }
  if (roomAccess !== undefined && isValidAccessRole(roomAccess) && roomAccess !== "actual") {
    return { role: roomAccess, from: "room_access_role" };
  }
  // ค่า invalid/ไม่มีที่ห้อง → สืบทอด global (ไม่ grant อะไรเพิ่ม)

  const globalAccess: unknown = profile.accessRole;
  if (globalAccess === "actual") return actual; // explicit same-as-actual
  if (globalAccess !== undefined && isValidAccessRole(globalAccess) && globalAccess !== "actual") {
    return { role: globalAccess, from: "global_access_role" };
  }
  return actual; // ไม่มีค่า = ตาม actual role
}

/** ค่าจาก template: DB (super admin แก้) ทับ audited default — audited default
 *  คือ "base" ของ template ทุก role (Restore Defaults ก็คือเขียนค่านี้ลง DB)
 *  ดังนั้น source ของผลลัพธ์รายงานเป็น "ระดับที่เลือก template" เสมอ */
function readTemplate(
  templates: RoleTemplates | null,
  role: TemplateRole,
  key: PermissionKey,
): boolean {
  const dbVal = readOverride(templates?.[role], key);
  if (dbVal !== undefined) return dbVal;
  return PERMISSION_ENTRIES.get(key)!.default[role];
}

/** resolve permission 1 action (pure — ไม่มี side effect) */
export function resolvePermission(input: PermissionResolveInput): PermissionResolution {
  const entry = PERMISSION_ENTRIES.get(input.key);
  if (!entry) return { ...DENY }; // unknown key → deny (fail closed)

  const actualTemplateRole = normalizeTemplateRole(input.actualRole);
  if (!actualTemplateRole) return { ...DENY }; // role ไม่รู้จัก → deny ทุกอย่าง

  const profile = input.profile;

  // 1) Per-Room Action Override
  const roomOverride = profile && input.roomId
    ? readOverride(profile.rooms?.[input.roomId]?.overrides, input.key)
    : undefined;
  if (roomOverride !== undefined) {
    return {
      allowed: roomOverride,
      source: "room_override",
      override: roomOverride ? "allow" : "deny",
      templateRole: null,
    };
  }

  // 2) Global Action Override
  const globalOverride = readOverride(profile?.global, input.key);
  if (globalOverride !== undefined) {
    return {
      allowed: globalOverride,
      source: "global_override",
      override: globalOverride ? "allow" : "deny",
      templateRole: null,
    };
  }

  // 3-5) Template ผ่าน access role (เว้น action โหวต — ใช้ actual role เป็นฐานเสมอ)
  const access = entry.actualRoleOnly
    ? { role: actualTemplateRole, from: "actual_role" } as AccessRoleResolution
    : resolveAccessRole(actualTemplateRole, profile, input.roomId);

  const templateRole = access.role;
  if (!templateRole) return { ...DENY };

  const value = readTemplate(input.templates, templateRole, input.key);
  return {
    allowed: value,
    source: access.from,
    override: null,
    templateRole,
  };
}

/** resolve ทั้งชุด (ใช้ใน UI summary / admin modal) — เรียงตาม registry */
export function resolveAll(
  input: Omit<PermissionResolveInput, "key">,
): Map<PermissionKey, PermissionResolution> {
  const out = new Map<PermissionKey, PermissionResolution>();
  for (const entry of PERMISSION_REGISTRY) {
    out.set(entry.key, resolvePermission({ ...input, key: entry.key }));
  }
  return out;
}

/** สร้าง profile จาก access role เดี่ยว (ใช้ทำ legacy deputy cutover:
 *  deputy เดิม = profile เสมือน { accessRole: "po" } — revoke ได้ผ่าน super admin) */
export function profileFromAccessRole(role: AccessRoleValue): MemberPermissionProfile {
  return { accessRole: role, schemaVersion: 1 };
}
