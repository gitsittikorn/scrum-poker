/**
 * ============================================================
 * 🔐 Permission Session — context ของ "ผู้ใช้ปัจจุบันในห้องปัจจุบัน"
 * ============================================================
 * ตัวกลางระหว่าง feature code (voting/clickup/ui/...) กับระบบ permission:
 *  - `can(permissionKey)` = คำถามเดียวที่ทุก action ถาม (UI + handler ใช้ชุดเดียวกัน)
 *  - real-time: ฟัง profile ตัวเอง + role templates จาก Firebase — super admin
 *    แก้สิทธิ์แล้วสมาชิกได้ค่าใหม่ทันทีไม่ต้อง refresh (ผ่าน onPermissionsChanged)
 *  - listener lifecycle: init ตอน joinRoom / destroy ตอน leave — ไม่มี stacking
 *    ไม่มี permission ห้องเก่าปนมาห้องใหม่
 *
 * Fail-closed / backward-compat:
 *  - โหลด profile พลาด (network/rules) → resolve ด้วย audited default ของ role
 *    เท่านั้น — fallback ไม่มีทาง grant สิทธิ์เกินกว่า default (fail closed
 *    ในความหมาย "ไม่เพิ่มสิทธิ์", ธุรกรรมเขียน Firebase เดิมก็พังอยู่แล้ว)
 *  - Legacy deputy cutover: สมาชิกที่ตรง deputy เดิม (uid/realName ตาม
 *    constants.ts) และ **ยังไม่มี profile** → ใช้ profile เสมือน accessRole=po
 *    (สิทธิ์เท่าที่เคยได้ ไม่มากกว่า) · พอมี profile แล้ว legacy ถูกเพิกเฉย
 *    → revoke ได้ผ่าน super admin · พอ migration ทำเครื่องหมาย completedAt
 *    legacy ปิดถาวรทั้งระบบ (ถอด constants ได้ใน commit ถัดไป)
 */
import { state } from "../state";
import { PO_DEPUTY_REAL_NAMES, PO_DEPUTY_UIDS } from "../constants";
import type {
  MemberPermissionProfile,
  PermissionKey,
  PermissionLoadStatus,
  PermissionResolution,
  RoleTemplates,
} from "./types";
import { resolvePermission } from "./resolver";
import {
  PERMISSION_MIGRATIONS_PATH,
  getRoleTemplatesState,
  subscribeMemberProfile,
  subscribeRoleTemplates,
} from "./store";
import { db, get, off, onValue, ref } from "../firebase";

interface PermissionSession {
  roomId: string | null;
  actualRole: string | null;
  memberId: string | null;
  profileStatus: PermissionLoadStatus;
  profile: MemberPermissionProfile | null;
  templatesStatus: PermissionLoadStatus;
  templates: RoleTemplates;
  /** ปิด legacy deputy ถ้า migration ทำเครื่องหมายเสร็จแล้ว */
  legacyDeputyDisabled: boolean;
}

let session: PermissionSession = blankSession();
let unsubProfile: (() => void) | null = null;
let unsubTemplates: (() => void) | null = null;
let migrationRef: ReturnType<typeof ref> | null = null;
const changeSubs = new Set<() => void>();

function blankSession(): PermissionSession {
  return {
    roomId: null,
    actualRole: null,
    memberId: null,
    profileStatus: "loading",
    profile: null,
    templatesStatus: "loading",
    templates: {},
    legacyDeputyDisabled: false,
  };
}

function emitChange(): void {
  for (const cb of changeSubs) cb();
}

/** ตรวจว่าผู้ใช้ปัจจุบันตรงกับ deputy เดิมตาม constants (uid ก่อน → realName)
 *  เงื่อนไขเท่าเดิมของ isRoomAdmin(): ต้อง join ด้วย role "dev" เท่านั้น */
function matchesLegacyDeputy(): boolean {
  if (state.currentRole !== "dev" || !state.currentUser) return false;
  if (state.currentUid && PO_DEPUTY_UIDS.includes(state.currentUid)) return true;
  return PO_DEPUTY_REAL_NAMES.includes(state.currentUser.realName ?? "");
}

/** เริ่ม session ตอน joinRoom — เรียกซ้ำ (switch room) ได้เพราะถอนของเก่าก่อน */
export function initPermissionSession(ctx: {
  roomId: string;
  actualRole: string;
  memberId: string | null;
}): void {
  destroyPermissionSession();
  session = {
    ...blankSession(),
    roomId: ctx.roomId,
    actualRole: ctx.actualRole,
    memberId: ctx.memberId,
  };

  // role templates — singleton listener (แชร์กับ admin panel)
  unsubTemplates = subscribeRoleTemplates((s) => {
    session.templatesStatus = s.status;
    session.templates = s.templates;
    emitChange();
  });

  // profile ของตัวเอง (memberId = null เช่นห้อง Wheel/TQM → ไม่มี profile)
  if (ctx.memberId) {
    unsubProfile = subscribeMemberProfile(ctx.memberId, (s) => {
      session.profileStatus = s.status;
      session.profile = s.profile;
      emitChange();
    });
  } else {
    session.profileStatus = "ready"; // ไม่มี member → ไม่มี profile = ใช้ default
    session.profile = null;
  }

  // cutover flag — อ่านครั้งเดียวต่อ session (super admin รัน migration แล้ว
  // จะปิด legacy path ทั้งระบบตั้งแต่ session ถัดไป)
  migrationRef = ref(db, `${PERMISSION_MIGRATIONS_PATH}/deputy/completedAt`);
  onValue(migrationRef, (snap) => {
    const disabled = snap.exists();
    if (session.legacyDeputyDisabled !== disabled) {
      session.legacyDeputyDisabled = disabled;
      emitChange();
    }
  });

  emitChange();
}

/** ถอนทุก listener + ล้าง state — เรียกตอน leaveRoom (กัน leak ข้ามห้อง) */
export function destroyPermissionSession(): void {
  unsubProfile?.();
  unsubProfile = null;
  unsubTemplates?.();
  unsubTemplates = null;
  if (migrationRef) {
    off(migrationRef);
    migrationRef = null;
  }
  session = blankSession();
  for (const cb of changeSubs) cb();
}

/** สมัครรับ event ตอน permission เปลี่ยน (real-time) — คืนฟังก์ชันถอน */
export function onPermissionsChanged(cb: () => void): () => void {
  changeSubs.add(cb);
  return () => changeSubs.delete(cb);
}

/** snapshot ปัจจุบัน (debug/UI) — ห้าม mutate */
export function getPermissionSession(): Readonly<PermissionSession> {
  return session;
}

/** profile ที่ใช้ตอน resolve — legacy deputy cutover แทรก profile เสมือน
 *  accessRole=po เมื่อ: ยังไม่มี profile จริง + ตรง deputy เดิม + ยังไม่ cutover */
function effectiveProfile(): MemberPermissionProfile | null {
  if (session.profile) return session.profile;
  if (session.legacyDeputyDisabled) return null;
  if (!matchesLegacyDeputy()) return null;
  return { accessRole: "po", schemaVersion: 1 };
}

/** คำถามเดียวของทุก action: "ผู้ใช้ปัจจุบันทำ action นี้ได้ไหม"
 *  (เฉพาะ permission ของสมาชิก — feature flags/super-admin restrictions/
 *   business rules อื่น ๆ ยังตรวจที่จุดใช้งานตามเดิม) */
export function can(permissionKey: PermissionKey): boolean {
  if (!session.roomId) return false; // ไม่ได้อยู่ห้อง = ไม่มีสิทธิ์ทำ action ในห้อง
  return resolvePermission({
    key: permissionKey,
    actualRole: session.actualRole,
    roomId: session.roomId,
    profile: effectiveProfile(),
    templates: session.templatesStatus === "ready" ? session.templates : null,
  }).allowed;
}

/** resolve แบบเต็ม (พร้อม source) — ใช้ debug/แสดงเหตุผล */
export function resolveForCurrentSession(permissionKey: PermissionKey): PermissionResolution {
  return resolvePermission({
    key: permissionKey,
    actualRole: session.actualRole,
    roomId: session.roomId,
    profile: effectiveProfile(),
    templates: session.templatesStatus === "ready" ? session.templates : null,
  });
}

/** helper สำหรับ test — เขียน session ตรง ๆ (production ห้ามใช้) */
export function __setSessionForTest(next: Partial<PermissionSession>): void {
  session = { ...session, ...next };
}

/** อ่าน cutover flag ครั้งเดียวแบบ get (ใช้ตอน migration UI รายงานสถานะ) */
export async function isLegacyDeputyCutoverComplete(): Promise<boolean> {
  const snap = await get(ref(db, `${PERMISSION_MIGRATIONS_PATH}/deputy/completedAt`));
  return snap.exists();
}

/** เทมเพลตปัจจุบันแบบ sync (สำหรับ UI ที่อยากอ่านค่า cache) */
export function currentTemplates(): RoleTemplates {
  return getRoleTemplatesState().templates;
}
