/**
 * ============================================================
 * 💾 Permission Store — Firebase Data Adapter
 * ============================================================
 * ทุกการอ่าน/เขียน permission ผ่านไฟล์นี้ที่เดียว (resolver เป็น pure,
 * session/adminUi เรียก store — ไม่มี logic Firebase ประปาย)
 *
 * Paths (อยู่นอก rooms/ ทั้งหมด → รอด delete room / clear all / cleanup):
 *   admin/rolePermissions/{po|dev|qa|ux}/{permissionKey} = boolean
 *       (+ _updatedAt/_updatedBy สำหรับ concurrency guard — reader ต้องกรอง
 *        key ที่ไม่ใช่ role ออก ผ่าน readRoleTemplates())
 *   admin/memberPermissions/{memberId}/... (ดู types.ts)
 *   admin/permissionAuditLogs/{pushId} (Round 2)
 *
 * Concurrency: บันทึกผ่าน runTransaction + updatedAt guard — แก้พร้อมกัน
 * หลาย session: ฝั่งหลังชน expectedUpdatedAt ของฝั่งแรก → คืน conflict
 * (ไม่เขียนทับการเปลี่ยนแปลงล่าสุดโดยเงียบ) · audit log append หลัง commit
 * (best-effort — พังแจ้ง error ให้ผู้ใช้เห็น ไม่ปล่อยเงียบ)
 */
import { db, get, onValue, off, push, ref, runTransaction, serverTimestamp, update } from "../firebase";
import type {
  AccessRoleValue,
  MemberPermissionProfile,
  PermissionAuditLog,
  PermissionKey,
  PermissionLoadStatus,
  RoleTemplates,
  TemplateRole,
} from "./types";
import { PERMISSION_ENTRIES, PERMISSION_REGISTRY, TEMPLATE_ROLES, isValidAccessRole } from "./registry";

export const ROLE_TEMPLATES_PATH = "admin/rolePermissions";
export const MEMBER_PERMISSIONS_PATH = "admin/memberPermissions";
export const PERMISSION_AUDIT_LOGS_PATH = "admin/permissionAuditLogs";
export const PERMISSION_MIGRATIONS_PATH = "admin/permissionMigrations";
export const PERMISSION_SCHEMA_VERSION = 1;

// ── validation helpers (ค่าจาก DB ถือเป็น untrusted — invalid = ถูกเพิกเฉย) ──

/** กรอง object ให้เหลือเฉพาะ permissionKey ที่รู้จัก + ค่า boolean จริง
 *  key ที่ไม่รู้จัก (registry เก่า/พิมพ์ผิด/แปลกปลอม) ถูกตัดทิ้ง — ไม่ grant อะไรเพิ่ม */
export function sanitizePermissionMap(raw: unknown): Partial<Record<PermissionKey, boolean>> {
  const out: Partial<Record<PermissionKey, boolean>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "boolean" && PERMISSION_ENTRIES.has(k as PermissionKey)) {
      out[k as PermissionKey] = v;
    }
  }
  return out;
}

/** แปลงค่าดิบจาก DB เป็น MemberPermissionProfile ที่ปลอดภัย (invalid ถูกเพิกเฉย) */
export function sanitizeMemberProfile(raw: unknown): MemberPermissionProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const profile: MemberPermissionProfile = {};
  if (isValidAccessRole(r.accessRole)) profile.accessRole = r.accessRole;
  profile.global = sanitizePermissionMap(r.global);
  if (r.rooms && typeof r.rooms === "object") {
    const rooms: MemberPermissionProfile["rooms"] = {};
    for (const [roomId, cfg] of Object.entries(r.rooms as Record<string, unknown>)) {
      if (!roomId || typeof roomId !== "string") continue;
      const c = (cfg && typeof cfg === "object" ? cfg : {}) as Record<string, unknown>;
      const roomCfg: NonNullable<MemberPermissionProfile["rooms"]>[string] = {};
      if (isValidAccessRole(c.accessRole)) roomCfg.accessRole = c.accessRole;
      roomCfg.overrides = sanitizePermissionMap(c.overrides);
      rooms[roomId] = roomCfg;
    }
    profile.rooms = rooms;
  }
  if (typeof r.updatedAt === "number") profile.updatedAt = r.updatedAt;
  if (typeof r.updatedBy === "string") profile.updatedBy = r.updatedBy;
  if (typeof r.schemaVersion === "number") profile.schemaVersion = r.schemaVersion;
  return profile;
}

/** แปลงค่าดิบของ rolePermissions เป็น RoleTemplates (ตัด _updatedAt/_updatedBy) */
export function readRoleTemplates(raw: unknown): RoleTemplates {
  const out: RoleTemplates = {};
  if (!raw || typeof raw !== "object") return out;
  for (const role of TEMPLATE_ROLES) {
    const map = (raw as Record<string, unknown>)[role];
    if (map && typeof map === "object") {
      out[role] = sanitizePermissionMap(map);
    }
  }
  return out;
}

// ── Role templates (singleton listener + cache — ใช้ร่วม session/admin) ──

interface TemplatesState {
  status: PermissionLoadStatus;
  templates: RoleTemplates;
  updatedAt: number | null;
}
let templatesState: TemplatesState = { status: "loading", templates: {}, updatedAt: null };
let templatesRef: ReturnType<typeof ref> | null = null;
const templatesSubs = new Set<(s: TemplatesState) => void>();

function emitTemplates(): void {
  for (const cb of templatesSubs) cb(templatesState);
}

/** เริ่มฟัง admin/rolePermissions (singleton — เรียกซ้ำไม่ stack listener) */
export function ensureRoleTemplatesListener(): void {
  if (templatesRef) return;
  templatesRef = ref(db, ROLE_TEMPLATES_PATH);
  onValue(
    templatesRef,
    (snap) => {
      const raw = snap.val();
      templatesState = {
        status: "ready",
        templates: readRoleTemplates(raw),
        updatedAt:
          raw && typeof raw === "object" && typeof (raw as Record<string, unknown>)._updatedAt === "number"
            ? (raw as Record<string, unknown>)._updatedAt as number
            : null,
      };
      emitTemplates();
    },
    (err) => {
      console.error("[PermStore] role templates listener error:", err);
      templatesState = { status: "error", templates: {}, updatedAt: null };
      emitTemplates();
    },
  );
}

/** สมัครรับ templates + เริ่ม listener — คืนฟังก์ชันถอน (กัน memory leak) */
export function subscribeRoleTemplates(cb: (s: TemplatesState) => void): () => void {
  ensureRoleTemplatesListener();
  templatesSubs.add(cb);
  cb(templatesState); // emit snapshot ปัจจุบันทันที
  return () => templatesSubs.delete(cb);
}

/** snapshot ปัจจุบัน (ไม่ subscribe) */
export function getRoleTemplatesState(): TemplatesState {
  return templatesState;
}

/** ตรวจ timestamp ปัจจุบันของ rolePermissions (ใช้เป็น expected ตอนเปิด modal) */
export async function fetchRoleTemplatesUpdatedAt(): Promise<number | null> {
  const snap = await get(ref(db, `${ROLE_TEMPLATES_PATH}/_updatedAt`));
  return snap.exists() ? (snap.val() as number) : null;
}

// ── Member profile (ราย memberId — session ใช้) ──

/** ฟัง profile ของสมาชิกคนเดียว — คืน unsubscribe (callback ได้ status ด้วย) */
export function subscribeMemberProfile(
  memberId: string,
  cb: (s: { status: PermissionLoadStatus; profile: MemberPermissionProfile | null }) => void,
): () => void {
  const r = ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}`);
  onValue(
    r,
    (snap) => {
      cb({ status: "ready", profile: sanitizeMemberProfile(snap.val()) });
    },
    (err) => {
      console.error("[PermStore] member profile listener error:", err);
      cb({ status: "error", profile: null });
    },
  );
  return () => {
    off(r);
  };
}

// ── ทุก profile (super admin panel ใช้) ──

export interface AllProfilesState {
  status: PermissionLoadStatus;
  profiles: Record<string, MemberPermissionProfile>;
}
let allProfilesState: AllProfilesState = { status: "loading", profiles: {} };
let allProfilesRef: ReturnType<typeof ref> | null = null;
const allProfilesSubs = new Set<(s: AllProfilesState) => void>();

/** ฟัง profile ทุกคน (super admin tab Member) — singleton listener */
export function subscribeAllMemberProfiles(cb: (s: AllProfilesState) => void): () => void {
  if (!allProfilesRef) {
    allProfilesRef = ref(db, MEMBER_PERMISSIONS_PATH);
    onValue(
      allProfilesRef,
      (snap) => {
        const raw = (snap.val() as Record<string, unknown> | null) ?? {};
        const profiles: Record<string, MemberPermissionProfile> = {};
        for (const [id, v] of Object.entries(raw)) {
          const p = sanitizeMemberProfile(v);
          if (p) profiles[id] = p;
        }
        allProfilesState = { status: "ready", profiles };
        for (const sub of allProfilesSubs) sub(allProfilesState);
      },
      (err) => {
        console.error("[PermStore] all-profiles listener error:", err);
        allProfilesState = { status: "error", profiles: {} };
        for (const sub of allProfilesSubs) sub(allProfilesState);
      },
    );
  }
  allProfilesSubs.add(cb);
  cb(allProfilesState);
  return () => allProfilesSubs.delete(cb);
}

export function getAllMemberProfilesState(): AllProfilesState {
  return allProfilesState;
}

// ── บันทึก (draft → diff → transaction + audit) ──

/** คำอธิบายการเปลี่ยนแปลง 1 รายการ — สำหรับ audit + UI summary */
export interface PermissionChange {
  scope: "global" | "room";
  roomId?: string;
  field: "accessRole" | "override";
  key?: PermissionKey;
  previous: unknown;
  next: unknown;
}

export class PermissionConflictError extends Error {
  constructor(message = "มีผู้อื่นแก้สิทธิ์นี้อยู่ระหว่างที่คุณแก้ — โหลดค่าใหม่แล้วตรวจสอบอีกครั้ง") {
    super(message);
    this.name = "PermissionConflictError";
  }
}

export interface SaveProfileResult {
  committed: boolean;
  updatedAt: number | null;
  changes: PermissionChange[];
}

/**
 * บันทึก profile ของสมาชิกด้วย draft ใหม่ทั้งชุด (มาจาก modal):
 * runTransaction บน admin/memberPermissions/{memberId} —
 *  1. เทียบ updatedAt ปัจจุบันกับ expected (null = ยังไม่เคยมี profile)
 *     ไม่ตรง → abort + คืน PermissionConflictError (ไม่เขียนทับของคนอื่น)
 *  2. เขียน draft ทั้งก้อน + updatedAt/updatedBy/schemaVersion (atomic ใน node เดียว)
 *  3. หลัง commit → append audit entries (best-effort, แจ้ง error ถ้าพัง)
 * Reset-to-inherit ทำง่าย: draft ไม่มี key นั้นอยู่แล้ว (เก็บเฉพาะ explicit)
 */
export async function saveMemberProfile(
  memberId: string,
  memberName: string,
  draft: MemberPermissionProfile,
  expectedUpdatedAt: number | null,
  actor: { uid: string; name: string },
): Promise<SaveProfileResult> {
  // diff ก่อนเขียน (ใช้ทำ audit + เช็คว่าค่าเปลี่ยนจริง — ค่าเดิมไม่สร้าง log)
  const changes = await diffProfileAgainstDb(memberId, draft);

  const tx = await runTransaction(ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}`), (current) => {
    const cur = sanitizeMemberProfile(current) ?? {};
    const curUpdatedAt = typeof cur.updatedAt === "number" ? cur.updatedAt : null;
    if (curUpdatedAt !== expectedUpdatedAt) return undefined; // conflict → abort
    const next: MemberPermissionProfile = { ...draft };
    next.updatedAt = serverTimestamp() as unknown as number;
    next.updatedBy = actor.name || actor.uid;
    next.schemaVersion = PERMISSION_SCHEMA_VERSION;
    return next as unknown as Record<string, unknown>;
  });

  if (!tx.committed) throw new PermissionConflictError();
  // ⚠️ committed snapshot อาจยังให้ serverTimestamp เป็น sentinel (ไม่ใช่ number)
  // — re-fetch updatedAt จาก server ตรง ๆ ไม่งั้น expected กลายเป็น null แล้ว
  // save รอบถัดไปบน modal เดิมชน guard กลายเป็น conflict ลม ๆ (เจอจริงตอน E2E)
  const fresh = await get(ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}/updatedAt`));
  const updatedAt = fresh.exists() && typeof fresh.val() === "number" ? (fresh.val() as number) : null;

  // audit (Round 2 UI อ่านคืน) — append เฉพาะ changes จริง ๆ พร้อม changeSetId เดียวกัน
  if (changes.length > 0) {
    await appendAuditLogs(
      changes.map((c) => ({
        actorUid: actor.uid,
        actorName: actor.name,
        targetMemberId: memberId,
        targetMemberName: memberName,
        action: c.field === "accessRole" ? (c.scope === "room" ? "update_room_access_role" : "update_global_access_role") : (c.scope === "room" ? "update_room_override" : "update_global_override"),
        scope: c.scope,
        roomId: c.roomId ?? null,
        permissionKey: c.key ?? null,
        previousValue: c.previous,
        newValue: c.next,
        changeSetId: `${memberId}-${updatedAt ?? Date.now()}`,
        schemaVersion: PERMISSION_SCHEMA_VERSION,
      })),
    );
  }

  return { committed: true, updatedAt, changes };
}

/** ลบ profile ทั้งชุดของสมาชิก (delete member → ยกเลิกสิทธิ์ที่ได้จาก profile) */
export async function deleteMemberProfile(
  memberId: string,
  memberName: string,
  actor: { uid: string; name: string },
): Promise<void> {
  const r = ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}`);
  const snap = await get(r);
  const prev = sanitizeMemberProfile(snap.val());
  await update(ref(db), { [`${MEMBER_PERMISSIONS_PATH}/${memberId}`]: null });
  if (prev) {
    await appendAuditLogs([
      {
        actorUid: actor.uid,
        actorName: actor.name,
        targetMemberId: memberId,
        targetMemberName: memberName,
        action: "delete_profile",
        scope: "global",
        roomId: null,
        permissionKey: null,
        previousValue: prev,
        newValue: null,
        changeSetId: `${memberId}-delete-${Date.now()}`,
        schemaVersion: PERMISSION_SCHEMA_VERSION,
      },
    ]);
  }
}

/** เทียบ draft กับค่าใน DB ปัจจุบัน — คืนเฉพาะจุดที่ต่างกันจริง (กัน duplicate log) */
async function diffProfileAgainstDb(
  memberId: string,
  draft: MemberPermissionProfile,
): Promise<PermissionChange[]> {
  const snap = await get(ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}`));
  const prev = sanitizeMemberProfile(snap.val()) ?? {};
  const changes: PermissionChange[] = [];

  // global access role
  if ((prev.accessRole ?? null) !== (draft.accessRole ?? null)) {
    changes.push({
      scope: "global",
      field: "accessRole",
      previous: prev.accessRole ?? null,
      next: draft.accessRole ?? null,
    });
  }
  // global overrides (เทียบ key รวมสองฝั่ง)
  const globalKeys = new Set([
    ...Object.keys(prev.global ?? {}),
    ...Object.keys(draft.global ?? {}),
  ]) as Set<PermissionKey>;
  for (const k of globalKeys) {
    const a = prev.global?.[k] ?? null;
    const b = draft.global?.[k] ?? null;
    if (a !== b) changes.push({ scope: "global", field: "override", key: k, previous: a, next: b });
  }
  // rooms
  const roomIds = new Set([...Object.keys(prev.rooms ?? {}), ...Object.keys(draft.rooms ?? {})]);
  for (const roomId of roomIds) {
    const pc = prev.rooms?.[roomId];
    const dc = draft.rooms?.[roomId];
    const pa = pc?.accessRole ?? null;
    const da = dc?.accessRole ?? null;
    if (pa !== da) {
      changes.push({ scope: "room", roomId, field: "accessRole", previous: pa, next: da });
    }
    const keys = new Set([
      ...Object.keys(pc?.overrides ?? {}),
      ...Object.keys(dc?.overrides ?? {}),
    ]) as Set<PermissionKey>;
    for (const k of keys) {
      const a = pc?.overrides?.[k] ?? null;
      const b = dc?.overrides?.[k] ?? null;
      if (a !== b) {
        changes.push({ scope: "room", roomId, field: "override", key: k, previous: a, next: b });
      }
    }
  }
  return changes;
}

/** append audit entries — multi-path update ชุดเดียว (atomic ภายในกลุ่ม)
 *  ⚠️ client-side log: integrity ขึ้นกับ client ส่งมาเอง (ยังไม่มี verified
 *  identity — ดู Security Limitations ใน docs) */
export async function appendAuditLogs(entries: Omit<PermissionAuditLog, "timestamp">[]): Promise<void> {
  if (entries.length === 0) return;
  const paths: Record<string, unknown> = {};
  for (const e of entries) {
    const key = push(ref(db, PERMISSION_AUDIT_LOGS_PATH)).key!;
    paths[`${PERMISSION_AUDIT_LOGS_PATH}/${key}`] = {
      ...e,
      timestamp: serverTimestamp(),
    };
  }
  try {
    await update(ref(db), paths);
  } catch (err) {
    console.error("[PermStore] audit log append failed:", err);
    // แจ้งตาม requirement: permission เปลี่ยนแต่ audit ไม่ถูกบันทึก = ต้องแจ้ง error
    throw new Error("บันทึกสิทธิ์สำเร็จ แต่เขียน Audit Log ไม่สำเร็จ — ตรวจสอบ console");
  }
}

// ── Role templates save ──

export interface SaveTemplatesResult {
  committed: boolean;
  updatedAt: number | null;
  changedCount: number;
}

/** บันทึก template ที่แก้ (sparse — เฉพาะค่าที่ต่างจาก audited default):
 *  transaction ทั้ง node + _updatedAt guard (concurrency) + audit หลัง commit */
export async function saveRoleTemplates(
  templates: RoleTemplates,
  expectedUpdatedAt: number | null,
  actor: { uid: string; name: string },
): Promise<SaveTemplatesResult> {
  // diff กับ DB จริง
  const snap = await get(ref(db, ROLE_TEMPLATES_PATH));
  const prev = readRoleTemplates(snap.val());
  const prevRaw = (snap.val() as Record<string, unknown> | null) ?? {};
  const prevUpdatedAt =
    typeof prevRaw._updatedAt === "number" ? prevRaw._updatedAt : null;

  const changes: PermissionChange[] = [];
  for (const role of TEMPLATE_ROLES) {
    const keys = new Set([
      ...Object.keys(prev[role] ?? {}),
      ...Object.keys(templates[role] ?? {}),
    ]) as Set<PermissionKey>;
    for (const k of keys) {
      const a = prev[role]?.[k] ?? null;
      const b = templates[role]?.[k] ?? null;
      if (a !== b) {
        changes.push({
          scope: "global",
          field: "override",
          key: k,
          previous: a === null ? "default" : a,
          next: b === null ? "default" : b,
        });
      }
    }
  }
  if (changes.length === 0) {
    return { committed: false, updatedAt: prevUpdatedAt, changedCount: 0 };
  }

  const tx = await runTransaction(ref(db, ROLE_TEMPLATES_PATH), (current) => {
    const curRaw = (current as Record<string, unknown> | null) ?? {};
    const curUpdatedAt = typeof curRaw._updatedAt === "number" ? curRaw._updatedAt : null;
    if (curUpdatedAt !== expectedUpdatedAt) return undefined; // conflict
    const next: Record<string, unknown> = {};
    for (const role of TEMPLATE_ROLES) {
      const map = templates[role];
      if (map && Object.keys(map).length > 0) {
        next[role] = map;
      }
    }
    next._updatedAt = serverTimestamp();
    next._updatedBy = actor.name || actor.uid;
    return next;
  });

  if (!tx.committed) throw new PermissionConflictError();
  // re-fetch _updatedAt จริงจาก server — เหตุผลเดียวกับ saveMemberProfile
  // (committed snapshot อาจคืน sentinel ของ serverTimestamp ทำให้ expected เพี้ยน)
  const fresh = await get(ref(db, `${ROLE_TEMPLATES_PATH}/_updatedAt`));
  const updatedAt = fresh.exists() && typeof fresh.val() === "number" ? (fresh.val() as number) : null;

  await appendAuditLogs(
    changes.map((c) => ({
      actorUid: actor.uid,
      actorName: actor.name,
      targetMemberId: "__role_template__", // template แก่ทั้ง role ไม่ผูกสมาชิกคนใดคนหนึ่ง
      targetMemberName: `Role Template: ${c.key ?? ""}`,
      action: "update_role_template" as const,
      scope: "global" as const,
      roomId: null,
      permissionKey: c.key ?? null,
      previousValue: c.previous,
      newValue: c.next,
      changeSetId: `templates-${updatedAt ?? Date.now()}`,
      schemaVersion: PERMISSION_SCHEMA_VERSION,
    })),
  );

  return { committed: true, updatedAt, changedCount: changes.length };
}

/** คืน audited default template ทั้งชุด (Restore Defaults ใน UI ใช้ — เขียนค่า
 *  default ลง DB จริงเพื่อให้สมาชิกทุกคนเห็นตรงกัน) */
export function auditedDefaultTemplates(): RoleTemplates {
  const out: RoleTemplates = {};
  for (const role of TEMPLATE_ROLES) {
    const map: Partial<Record<PermissionKey, boolean>> = {};
    for (const e of PERMISSION_REGISTRY) map[e.key] = e.default[role];
    out[role] = map;
  }
  return out;
}

/** อ่าน updatedAt ของ profile (ใช้เป็น expected ตอนเปิด modal) */
export async function fetchProfileUpdatedAt(memberId: string): Promise<number | null> {
  const snap = await get(ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}/updatedAt`));
  return snap.exists() && typeof snap.val() === "number" ? (snap.val() as number) : null;
}

/** อ่าน profile ครั้งเดียวแบบ get (initial load ของ modal — ไม่ต้อง dance กับ listener) */
export async function fetchMemberProfile(
  memberId: string,
): Promise<{ profile: MemberPermissionProfile | null; updatedAt: number | null }> {
  const snap = await get(ref(db, `${MEMBER_PERMISSIONS_PATH}/${memberId}`));
  const profile = sanitizeMemberProfile(snap.val());
  return { profile, updatedAt: profile?.updatedAt ?? null };
}

/** type re-exports อำนวยความสะดวก */
export type { TemplateRole, AccessRoleValue };
