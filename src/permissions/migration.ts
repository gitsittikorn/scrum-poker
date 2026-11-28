/**
 * ============================================================
 * 🔄 Legacy Deputy Migration — ย้ายสิทธิ์ deputy hardcode เข้าระบบใหม่
 * ============================================================
 * สถานะ deputy เดิมมาจาก constants.ts (PO_DEPUTY_REAL_NAMES / PO_DEPUTY_UIDS)
 * การ migration สร้าง permission profile { accessRole: "po" } ให้ deputy แต่ละคน
 * ด้วย member ID จริง → จากนั้น super admin revoke/แก้ได้ผ่านหน้าเว็บ
 *
 * Cutover Strategy (ROUND 2 §11):
 *   1. Dry Run — รายงานว่าจะสร้างอะไรบ้าง (ไม่เขียนอะไร)
 *   2. Migrate — สร้าง profile ให้ deputy ที่ยังไม่มี (idempotent — รันซ้ำ
 *      รายการเดิมเป็น "existing" ไม่เขียนทับ custom permission ของใคร)
 *   3. ตรวจผล — รายงาน created/existing/conflict
 *   4. Complete Cutover — ตั้ง admin/permissionMigrations/deputy/completedAt
 *      → legacy path (constants) ปิดทั้งระบบตั้งแต่ session ถัดไป
 *      (ตัว constants ยังอยู่ในโค้ดแต่เฉย ๆ — ถอดได้ใน commit ถัดไป)
 *   Rollback: ลบ flag completedAt → legacy กลับมาทำงาน (สำหรับ emergency)
 *
 * ⚠️ ห้ามรัน production migration โดยไม่ได้รับอนุญาต — ปุ่มใน admin panel
 *    มี confirm 2 ชั้น + dry-run เป็น default แนวทาง
 */
import { db, get, ref, runTransaction, serverTimestamp, update, remove } from "../firebase";
import { PO_DEPUTY_REAL_NAMES, PO_DEPUTY_UIDS } from "../constants";
import { getAllMembers } from "../members";
import { PERMISSION_MIGRATIONS_PATH, PERMISSION_SCHEMA_VERSION, appendAuditLogs, fetchMemberProfile } from "./store";
import type { MemberPermissionProfile } from "./types";

export interface DeputyMigrationEntry {
  /** ชื่อ deputy จาก constants */
  deputyName: string;
  memberId: string | null;
  memberName: string | null;
  status: "would-create" | "created" | "existing" | "conflict";
  note?: string;
}

export interface DeputyMigrationReport {
  dryRun: boolean;
  ranAt: number;
  totalMembersChecked: number;
  entries: DeputyMigrationEntry[];
  /** deputy แบบ uid-only (PO_DEPUTY_UIDS) — จับคู่ member อัตโนมัติไม่ได้ */
  uidOnlyDeputies: string[];
  conflicts: string[];
  /** สรุปสำหรับหน้า UI */
  summary: { created: number; existing: number; conflicts: number; wouldCreate: number };
}

export interface DeputyCutoverStatus {
  completed: boolean;
  completedAt: number | null;
}

/** ตรวจ cutover flag ปัจจุบัน */
export async function getDeputyCutoverStatus(): Promise<DeputyCutoverStatus> {
  const snap = await get(ref(db, `${PERMISSION_MIGRATIONS_PATH}/deputy/completedAt`));
  return snap.exists()
    ? { completed: true, completedAt: (snap.val() as number) ?? null }
    : { completed: false, completedAt: null };
}

/**
 * รัน migration — dryRun = true ไม่เขียนอะไรเลย (รายงานอย่างเดียว)
 * Idempotent: deputy ที่มี profile อยู่แล้ว = "existing" ไม่ถูกแตะ
 * Conflict: ไม่พบชื่อใน member list / ชื่อซ้ำหลาย entry → รายงาน ไม่เดา
 */
export async function runDeputyMigration(dryRun: boolean): Promise<DeputyMigrationReport> {
  const all = getAllMembers();
  const entries: DeputyMigrationEntry[] = [];
  const conflicts: string[] = [];
  let created = 0;
  let existing = 0;
  let wouldCreate = 0;

  for (const deputyName of PO_DEPUTY_REAL_NAMES) {
    // deputy เดิมต้อง join ด้วย role dev → จับคู่เฉพาะคอลัมน์ dev
    const matches = all.filter(([id, m]) => m.role === "dev" && m.name === deputyName);
    if (matches.length === 0) {
      const note = `ไม่พบชื่อ "${deputyName}" ในคอลัมน์ Dev ของ member list`;
      conflicts.push(note);
      entries.push({ deputyName, memberId: null, memberName: null, status: "conflict", note });
      continue;
    }
    if (matches.length > 1) {
      const note = `ชื่อ "${deputyName}" ซ้ำ ${matches.length} entry ในคอลัมน์ Dev — เลือกคนให้ถูกก่อน (ลบ entry ซ้ำใน tab Member)`;
      conflicts.push(note);
      entries.push({
        deputyName,
        memberId: null,
        memberName: null,
        status: "conflict",
        note,
      });
      continue;
    }
    const [memberId, member] = matches[0];
    const { profile } = await fetchMemberProfile(memberId);
    if (profile && (profile.accessRole !== undefined || (profile.global && Object.keys(profile.global).length > 0) || (profile.rooms && Object.keys(profile.rooms).length > 0))) {
      // มี profile จริงแล้ว — ไม่เขียนทับ custom permission ของเขา (idempotent)
      existing++;
      entries.push({
        deputyName,
        memberId,
        memberName: member.name,
        status: "existing",
        note: `มี profile อยู่แล้ว (accessRole=${profile.accessRole ?? "actual"} + override ${
          Object.keys(profile.global ?? {}).length + Object.keys(profile.rooms ?? {}).length
        } จุด) — ไม่ถูกแตะ`,
      });
      continue;
    }
    if (dryRun) {
      wouldCreate++;
      entries.push({ deputyName, memberId, memberName: member.name, status: "would-create" });
      continue;
    }
    // สร้าง profile: accessRole=po = สิทธิ์เท่าที่ deputy เคยได้ (ไม่มากกว่า)
    // transaction + expected null → ถ้ามีคนสร้างแซงไปก่อนจะ abort → รันซ้ำเป็น existing
    const tx = await runTransaction(ref(db, `admin/memberPermissions/${memberId}`), (current) => {
      if (current) return undefined; // มี profile แล้ว (แข่งกันเขียน) — ไม่ทับ
      const next: MemberPermissionProfile = {
        accessRole: "po",
        updatedAt: serverTimestamp() as unknown as number,
        updatedBy: "deputy-migration",
        schemaVersion: PERMISSION_SCHEMA_VERSION,
      };
      return next as unknown as Record<string, unknown>;
    });
    if (tx.committed) {
      created++;
      entries.push({ deputyName, memberId, memberName: member.name, status: "created" });
      await appendAuditLogs([
        {
          actorUid: "deputy-migration",
          actorName: "Deputy Migration",
          targetMemberId: memberId,
          targetMemberName: member.name,
          action: "legacy_deputy_migration",
          scope: "global",
          roomId: null,
          permissionKey: null,
          previousValue: null,
          newValue: "accessRole=po",
          changeSetId: `deputy-migration-${memberId}`,
          schemaVersion: PERMISSION_SCHEMA_VERSION,
        },
      ]);
    } else {
      existing++;
      entries.push({
        deputyName,
        memberId,
        memberName: member.name,
        status: "existing",
        note: "มีคนสร้าง profile ไปก่อนหน้า (แข่งกันเขียน) — ไม่ถูกแตะ",
      });
    }
  }

  return {
    dryRun,
    ranAt: Date.now(),
    totalMembersChecked: all.length,
    entries,
    uidOnlyDeputies: [...PO_DEPUTY_UIDS],
    conflicts,
    summary: { created, existing, conflicts: conflicts.length, wouldCreate },
  };
}

/** ปิด legacy path ถาวร (หลัง migration เสร็จ + ตรวจผลแล้ว) — confirm 2 ชั้นที่ UI */
export async function completeDeputyCutover(actor: { uid: string; name: string }): Promise<void> {
  const now = serverTimestamp();
  await update(ref(db), { [`${PERMISSION_MIGRATIONS_PATH}/deputy/completedAt`]: now });
  await appendAuditLogs([
    {
      actorUid: actor.uid,
      actorName: actor.name,
      targetMemberId: "__system__",
      targetMemberName: "Legacy Deputy Cutover",
      action: "legacy_deputy_migration",
      scope: "global",
      roomId: null,
      permissionKey: null,
      previousValue: "legacy-active",
      newValue: "cutover-complete",
      changeSetId: "deputy-cutover",
      schemaVersion: PERMISSION_SCHEMA_VERSION,
    },
  ]);
}

/** Rollback cutover (emergency) — legacy path กลับมาทำงานสำหรับคนที่ยังไม่มี profile */
export async function rollbackDeputyCutover(actor: { uid: string; name: string }): Promise<void> {
  await remove(ref(db, `${PERMISSION_MIGRATIONS_PATH}/deputy/completedAt`));
  await appendAuditLogs([
    {
      actorUid: actor.uid,
      actorName: actor.name,
      targetMemberId: "__system__",
      targetMemberName: "Legacy Deputy Cutover",
      action: "legacy_deputy_migration",
      scope: "global",
      roomId: null,
      permissionKey: null,
      previousValue: "cutover-complete",
      newValue: "legacy-active (rollback)",
      changeSetId: `deputy-cutover-rollback-${Date.now()}`,
      schemaVersion: PERMISSION_SCHEMA_VERSION,
    },
  ]);
}
