// Unit tests ของ Permission Resolver (pure) + Registry — ROUND 1 §18
// ครอบคลุม: precedence ทุกระดับ, explicit false, unknown key, invalid data,
// missing profile/template, actual role independence (โหวต), permission source
import { describe, it, expect } from "vitest";
import { resolvePermission, resolveAccessRole } from "../permissions/resolver";
import { PERMISSION_REGISTRY, PERMISSION_ENTRIES, normalizeTemplateRole } from "../permissions/registry";
import type { MemberPermissionProfile, PermissionKey, RoleTemplates } from "../permissions/types";

const base = {
  key: "voting_reveal" as PermissionKey,
  actualRole: "dev",
  roomId: "Kitsune",
  profile: null as MemberPermissionProfile | null,
  templates: null as RoleTemplates | null,
};

const VOTE: PermissionKey = "voting_vote";

describe("registry — single source of truth", () => {
  it("ไม่มี key ซ้ำใน registry", () => {
    const keys = PERMISSION_REGISTRY.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("ทุก entry มี default ครบ 4 role", () => {
    for (const e of PERMISSION_REGISTRY) {
      expect(e.default.po).toBeTypeOf("boolean");
      expect(e.default.dev).toBeTypeOf("boolean");
      expect(e.default.qa).toBeTypeOf("boolean");
      expect(e.default.ux).toBeTypeOf("boolean");
    }
  });

  it("default ตรงกับ behavior เดิม: admin-action เป็น po เท่านั้น, ทั่วไปทุก role", () => {
    expect(PERMISSION_ENTRIES.get("voting_reveal")!.default).toEqual({ po: true, dev: false, qa: false, ux: false });
    expect(PERMISSION_ENTRIES.get("chat_send")!.default).toEqual({ po: true, dev: true, qa: true, ux: true });
    expect(PERMISSION_ENTRIES.get("voting_vote")!.default).toEqual({ po: true, dev: true, qa: true, ux: true });
  });

  it("action โหวตถูก mark actualRoleOnly", () => {
    expect(PERMISSION_ENTRIES.get(VOTE)!.actualRoleOnly).toBe(true);
    expect(PERMISSION_ENTRIES.get("voting_custom_vote")!.actualRoleOnly).toBe(true);
    expect(PERMISSION_ENTRIES.get("voting_reveal")!.actualRoleOnly).toBeFalsy();
  });

  it("normalizeTemplateRole: admin วัดเป็น po (ตาม isPO เดิม) / role ไม่รู้จัก = null", () => {
    expect(normalizeTemplateRole("po")).toBe("po");
    expect(normalizeTemplateRole("admin")).toBe("po");
    expect(normalizeTemplateRole("dev")).toBe("dev");
    expect(normalizeTemplateRole("qa")).toBe("qa");
    expect(normalizeTemplateRole("ux")).toBe("ux");
    expect(normalizeTemplateRole("mk")).toBeNull();
    expect(normalizeTemplateRole(null)).toBeNull();
  });
});

describe("actual role default (level 5-6)", () => {
  it("ไม่มี profile/template → Dev ใช้ audited default ของ dev (reveal = deny)", () => {
    const r = resolvePermission({ ...base });
    expect(r.allowed).toBe(false);
    expect(r.source).toBe("actual_role"); // audited default = base ของ template dev
    expect(r.templateRole).toBe("dev");
  });

  it("PO ตาม role → reveal ได้ (พฤติกรรมเดิม)", () => {
    const r = resolvePermission({ ...base, actualRole: "po" });
    expect(r.allowed).toBe(true);
    expect(r.source).toBe("actual_role");
    expect(r.templateRole).toBe("po");
  });

  it("super admin join ด้วย role admin → วัดเป็น template po", () => {
    const r = resolvePermission({ ...base, actualRole: "admin" });
    expect(r.allowed).toBe(true);
    expect(r.templateRole).toBe("po");
  });

  it("actual role ไม่รู้จัก → deny ทุกอย่าง (fail closed)", () => {
    const r = resolvePermission({ ...base, actualRole: "hacker" });
    expect(r.allowed).toBe(false);
    // แม้แต่ action ที่ default เป็น allow ทุก role
    const r2 = resolvePermission({ ...base, actualRole: "hacker", key: "chat_send" });
    expect(r2.allowed).toBe(false);
  });
});

describe("unknown key / invalid data — fail closed", () => {
  it("unknown permission key → deny", () => {
    const r = resolvePermission({ ...base, key: "does_not_exist" as PermissionKey });
    expect(r.allowed).toBe(false);
    // แม้จะมี profile ให้ allow พิเศษก็ตาม — unknown key ต้อง deny เสมอ
    const r2 = resolvePermission({
      ...base,
      key: "does_not_exist" as PermissionKey,
      actualRole: "po",
      profile: { accessRole: "po" },
    });
    expect(r2.allowed).toBe(false);
  });

  it("override ค่าไม่ใช่ boolean (invalid) → ถูกเพิกเฉย = inherit", () => {
    const profile = { global: { voting_reveal: "yes" as unknown as boolean } };
    const r = resolvePermission({ ...base, actualRole: "po", profile });
    expect(r.allowed).toBe(true); // จาก default po — ค่า invalid ไม่ทำอะไร
    expect(r.source).toBe("actual_role");
  });

  it("accessRole ค่า invalid → ถือว่าไม่มีค่า (ใช้ actual role)", () => {
    const profile = { accessRole: "superadmin" as unknown as "po" };
    const r = resolvePermission({ ...base, profile });
    expect(r.templateRole).toBe("dev");
    expect(r.allowed).toBe(false); // dev default — ค่า invalid ไม่ grant เพิ่ม
  });

  it("roomId null → room override หายไป แต่ global override ยังใช้ได้", () => {
    const profile = {
      global: { voting_reveal: true },
      rooms: { Kitsune: { overrides: { voting_reveal: false } } },
    };
    expect(resolvePermission({ ...base, profile, roomId: null }).allowed).toBe(true); // global allow
    expect(resolvePermission({ ...base, profile, roomId: "Kitsune" }).allowed).toBe(false); // room deny
  });
});

describe("global access role (level 4)", () => {
  it("Dev + Global Access Role = PO → ได้สิทธิ์ตาม template po", () => {
    const r = resolvePermission({ ...base, profile: { accessRole: "po" } });
    expect(r.allowed).toBe(true);
    expect(r.source).toBe("global_access_role");
    expect(r.templateRole).toBe("po");
  });

  it("Global Access Role = 'actual' (explicit) → ใช้ actual role", () => {
    const r = resolvePermission({ ...base, profile: { accessRole: "actual" } });
    expect(r.templateRole).toBe("dev");
    expect(r.source).toBe("actual_role");
  });

  it("access role = po ไม่ทำให้กลายเป็น super admin — ไม่มี key ไหน grant สิทธิ์ super admin", () => {
    // registry ไม่มี permission ของ super admin console อยู่เลย (ระบบแยก)
    expect(PERMISSION_ENTRIES.size).toBe(PERMISSION_REGISTRY.length);
  });
});

describe("per-room access role (level 3)", () => {
  it("Room Access Role ทับ Global Access Role", () => {
    const profile: MemberPermissionProfile = {
      accessRole: "po",
      rooms: { Kitsune: { accessRole: "dev" } },
    };
    // Kitsune ใช้ room access = dev → deny
    expect(resolvePermission({ ...base, profile, roomId: "Kitsune" }).templateRole).toBe("dev");
    // ห้องอื่นสืบทอด global = po → allow
    expect(resolvePermission({ ...base, profile, roomId: "Phoenix" }).templateRole).toBe("po");
  });

  it("Room Access Role = 'actual' → ใช้ actual role โดยเฉพาะ (ไม่สืบทอด global po)", () => {
    const profile: MemberPermissionProfile = {
      accessRole: "po",
      rooms: { Kitsune: { accessRole: "actual" } },
    };
    const r = resolvePermission({ ...base, profile, roomId: "Kitsune" });
    expect(r.templateRole).toBe("dev");
    expect(r.allowed).toBe(false);
    expect(r.source).toBe("actual_role");
  });

  it("ห้องที่ไม่มี config สืบทอด global access role", () => {
    const profile: MemberPermissionProfile = { accessRole: "po", rooms: { Phoenix: { accessRole: "qa" } } };
    expect(resolvePermission({ ...base, profile, roomId: "Kitsune" }).templateRole).toBe("po");
  });
});

describe("action override (level 1-2) + precedence", () => {
  it("Room override ชนะทุกอย่าง", () => {
    const profile: MemberPermissionProfile = {
      accessRole: "po",
      global: { voting_reveal: false },
      rooms: { Kitsune: { overrides: { voting_reveal: true } } },
    };
    const r = resolvePermission({ ...base, profile, roomId: "Kitsune" });
    expect(r.allowed).toBe(true);
    expect(r.source).toBe("room_override");
    expect(r.override).toBe("allow");
  });

  it("Global override ชนะ access role (ทั้ง global และ room)", () => {
    const profile: MemberPermissionProfile = {
      accessRole: "po",
      global: { voting_reveal: false },
      rooms: { Kitsune: { accessRole: "po" } }, // เปลี่ยน access role ที่ห้อง — override รวมยังมีผล
    };
    const r = resolvePermission({ ...base, profile, roomId: "Kitsune" });
    expect(r.allowed).toBe(false);
    expect(r.source).toBe("global_override");
  });

  it("explicit false ไม่ถูกแทนด้วย default allow (กัน `|| default` bug)", () => {
    // dev default chat_send = true, override deny = false ต้องชนะ
    const profile = { global: { chat_send: false } };
    const r = resolvePermission({ ...base, key: "chat_send", profile });
    expect(r.allowed).toBe(false);
    expect(r.override).toBe("deny");
  });

  it("Global Deny + Room Allow → ห้องนั้น allow, ห้องอื่น deny (ตัวอย่างใน spec)", () => {
    const profile: MemberPermissionProfile = {
      accessRole: "po",
      global: { room_kick_member: false },
      rooms: { Kitsune: { overrides: { room_kick_member: true } } },
    };
    expect(resolvePermission({ ...base, key: "room_kick_member", profile, roomId: "Kitsune" }).allowed).toBe(true);
    expect(resolvePermission({ ...base, key: "room_kick_member", profile, roomId: "Phoenix" }).allowed).toBe(false);
    expect(resolvePermission({ ...base, key: "room_kick_member", profile, roomId: "Phoenix" }).source).toBe("global_override");
  });

  it("ลำดับครบ 6 ระดับ: room override > global override > room access > global access > actual > default", () => {
    // (1) room override ชนะ room access
    const p1: MemberPermissionProfile = { rooms: { Kitsune: { accessRole: "po", overrides: { voting_reveal: false } } } };
    expect(resolvePermission({ ...base, profile: p1, roomId: "Kitsune" }).allowed).toBe(false);
    // (2) global override ชนะ global access
    const p2: MemberPermissionProfile = { accessRole: "po", global: { voting_reveal: false } };
    expect(resolvePermission({ ...base, profile: p2 }).allowed).toBe(false);
    // (3) room access ชนะ global access
    const p3: MemberPermissionProfile = { accessRole: "dev", rooms: { Kitsune: { accessRole: "po" } } };
    expect(resolvePermission({ ...base, profile: p3, roomId: "Kitsune" }).allowed).toBe(true);
    // (4) global access ชนะ actual
    const p4: MemberPermissionProfile = { accessRole: "po" };
    expect(resolvePermission({ ...base, profile: p4 }).allowed).toBe(true);
    // (5) actual role po + ไม่มี template ใน DB → ใช้ audited default ของ po (source = ระดับ actual)
    expect(resolvePermission({ ...base, actualRole: "po" }).source).toBe("actual_role");
  });
});

describe("role template จาก DB (super admin แก้)", () => {
  it("template DB ทับ audited default และรายงาน source ตามระดับ access", () => {
    const templates = { dev: { voting_reveal: true } };
    const r = resolvePermission({ ...base, templates });
    expect(r.allowed).toBe(true);
    expect(r.source).toBe("actual_role"); // templateRole มาจาก actual role
  });

  it("แก้ template แล้วสมาชิก inherit ได้ค่าใหม่ — แต่ override รายคนไม่โดนเขียนทับ", () => {
    const templates = { dev: { voting_reveal: true } };
    // dev ธรรมดา inherit → allow ตาม template ใหม่
    expect(resolvePermission({ ...base, templates }).allowed).toBe(true);
    // dev ที่ override deny ไว้เอง → deny เหมือนเดิม
    const r = resolvePermission({ ...base, templates, profile: { global: { voting_reveal: false } } });
    expect(r.allowed).toBe(false);
    expect(r.source).toBe("global_override");
  });

  it("template ค่า invalid (ไม่ใช่ boolean) → ตกไป default", () => {
    const templates = { dev: { voting_reveal: "yes" as unknown as boolean } };
    expect(resolvePermission({ ...base, templates }).allowed).toBe(false);
  });

  it("missing template (ยังไม่เคยตั้งค่า) → ใช้ audited default ไม่ใช่ error", () => {
    expect(resolvePermission({ ...base, templates: {} }).source).toBe("actual_role");
  });
});

describe("actual role independence — การโหวต (spec §6)", () => {
  it("Dev + Access Role PO → ยังโหวตได้ในฐานะ Dev (actualRoleOnly ใช้ actual เป็นฐาน)", () => {
    const r = resolvePermission({ ...base, key: VOTE, profile: { accessRole: "po" } });
    expect(r.allowed).toBe(true); // dev default vote = true
    expect(r.templateRole).toBe("dev"); // ← ฐานเป็น dev ไม่ใช่ po
    expect(r.source).toBe("actual_role");
  });

  it("PO + Access Role Dev → ยังโหวตได้ (vote ไม่ถูกตัดโดย access role)", () => {
    const r = resolvePermission({ ...base, actualRole: "po", key: VOTE, profile: { accessRole: "dev" } });
    expect(r.allowed).toBe(true);
    expect(r.templateRole).toBe("po");
  });

  it("QA + Access Role PO → โหวตใช้ template QA (ถ้าแก้ template QA ให้ห้ามโหวตก็ถูกจำกัด)", () => {
    const templates = { qa: { voting_vote: false } };
    const r = resolvePermission({
      ...base,
      actualRole: "qa",
      key: VOTE,
      profile: { accessRole: "po" },
      templates,
    });
    expect(r.allowed).toBe(false); // actual role template (qa) ที่ถูกแก้เท่านั้นคุมโหวต
  });

  it("individual override จำกัดสิทธิ์โหวตได้ (แต่ไม่ grant เกิน business rules)", () => {
    const r = resolvePermission({ ...base, key: VOTE, profile: { global: { voting_vote: false } } });
    expect(r.allowed).toBe(false);
    expect(r.source).toBe("global_override");
    // ส่วน grant ผ่าน override ยังทำได้ (คนที่ template ปิด)
    const r2 = resolvePermission({
      ...base,
      key: VOTE,
      templates: { dev: { voting_vote: false } },
      profile: { global: { voting_vote: true } },
    });
    expect(r2.allowed).toBe(true);
  });
});

describe("resolveAccessRole — แยก 'สืบทอด' ออกจาก 'ตาม actual'", () => {
  it("ไม่มี room config เลย = สืบทอด global", () => {
    const r = resolveAccessRole("dev", { accessRole: "po" }, "Kitsune");
    expect(r.role).toBe("po");
    expect(r.from).toBe("global_access_role");
  });
  it("room ไม่มี accessRole (มีแต่ override) = ยังสืบทอด global", () => {
    const r = resolveAccessRole("dev", { accessRole: "po", rooms: { Kitsune: { overrides: {} } } }, "Kitsune");
    expect(r.from).toBe("global_access_role");
  });
  it("room accessRole = actual ไม่ใช่การสืบทอด — บังคับ actual เสมอ", () => {
    const r = resolveAccessRole("dev", { accessRole: "po", rooms: { Kitsune: { accessRole: "actual" } } }, "Kitsune");
    expect(r.role).toBe("dev");
    expect(r.from).toBe("actual_role");
  });
});

describe("resolveAll", () => {
  it("resolve ครบทุก key ตามลำดับ registry", async () => {
    const { resolveAll } = await import("../permissions/resolver");
    const map = resolveAll({ actualRole: "dev", roomId: "Kitsune", profile: null, templates: null });
    expect(map.size).toBe(PERMISSION_REGISTRY.length);
    expect(map.get("chat_send")!.allowed).toBe(true);
    expect(map.get("voting_reveal")!.allowed).toBe(false);
  });
});
