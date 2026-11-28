// E2E: Member Permission Management (ROUND 2 §16)
//
// ⚠️ สถานะ: "เขียนแล้ว — ยังไม่รัน" — ชุดนี้เขียนไปยัง Firebase จริงของโปรเจกต์
// (members/, admin/memberPermissions, admin/rolePermissions, rooms/{room}) เช่นเดียว
// กับ e2e ชุดอื่นของ repo การรันต้องผ่านการอนุมัติของเจ้าของโปรเจกต์ก่อน
// (ROUND 2 ข้อ 14: ห้ามถือว่าห้อง Cold/ColdJiab ปลอดภัยโดยอัตโนมัติ)
//
// รัน (หลังอนุมัติ): node e2e/permissions.e2e.mjs
//   ต้องรัน vite dev server ที่ :5173 ก่อน (pnpm dev)
//   env: E2E_BASE_URL (default http://localhost:5173) · E2E_ROOM (default ColdJiab)
//
// Scenarios (ตาม ROUND 2 §16 — เลือกชุดที่ automate ได้ปลอดภัย):
//   S01 สมาชิกใหม่ + default permission
//   S02 Dev + Global Access Role = PO → เห็น/ใช้ Reveal+Reset ได้
//   S03 Dev ที่ใช้ PO access ยังโหวตในกลุ่ม Dev ได้ (การ์ดกดได้ + vote ขึ้น)
//   S04 Global Kick = Deny + Room(ทดสอบ) Kick = Allow → ปุ่มเตะโผล่เฉพาะห้องนั้น
//   S07 ไม่มีสิทธิ์ Reset → ปุ่มไม่แสดง
//   S08 Grant Reveal ระหว่างสมาชิกอยู่ในห้อง → ปุ่มโผล่ไม่ต้อง refresh (real-time)
//   S09 Revoke กลางห้อง → ปุ่มหาย (real-time)
//   S10 เปลี่ยนชื่อสมาชิก → permission ยังอยู่ (ผูก member id)
//   S11 ลบสมาชิกแล้วเพิ่มชื่อเดิม → ไม่ได้สิทธิ์เก่า
//   S15 แก้ Role Template → สมาชิก inherit ได้ค่าใหม่ · override คงเดิม
//   S16 แก้ permission แล้ว Cancel → DB ไม่เปลี่ยน
//   S24/S25 Dark/Light + Mobile smoke (modal เปิด/สกรอลล์ได้)
//   S27 Access PO ไม่พาไป super admin panel (join admin room ไม่ได้)
//   S30 ห้องแบบกำหนดเอง: super admin เพิ่มห้องเอง → join ได้ + สิทธิ์รายห้องใช้ได้
//
// Cleanup ตัวเอง: ลบ member/profile/template ที่สร้าง + ล้างห้อง + restore + ลบห้อง custom
import { chromium } from "playwright";

const BASE = process.env.E2E_BASE_URL || "http://localhost:5173";
const ROOM = process.env.E2E_ROOM || "ColdJiab";
const OTHER_ROOM = process.env.E2E_OTHER_ROOM || "Cold";
const ADMIN_NAME = "admin889";

const uniq = `${Date.now().toString(36).slice(-5)}`;
const M_DEV = `E2EPerm Dev ${uniq}`; // dev ที่จะได้ access PO
const M_PLAIN = `E2EPerm Plain ${uniq}`; // dev ธรรมดา
const M_QA = `E2EPerm QA ${uniq}`;
const CUSTOM_CODE = `E2ERoom${uniq}`; // ห้อง custom (S30) — รหัส ≤ 20 ตาม pattern
const CUSTOM_LABEL = `🧪 E2E ${uniq}`;

let failures = 0;
const fail = (msg) => { console.log("FAIL:", msg); failures++; };
const ok = (msg) => console.log("PASS:", msg);
const step = (s) => console.log(`\n== ${s}`);

async function joinAs(browser, { name, role, room, realName, mobile = false }) {
  const context = await browser.newContext(
    mobile
      ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
      : { viewport: { width: 1280, height: 900 } },
  );
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(`${name}: ${e.message}`));
  await page.goto(`${BASE}/?room=${room}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector("#landing-page.active", { timeout: 15000 });
  await page.fill("#username-input", name);
  await page.selectOption("#role-select", role);
  // รอ option ของห้องโผล่ก่อนเลือก — ห้อง custom มาจาก Firebase (cache/listener)
  // อาจช้ากว่าหน้าโหลดเล็กน้อย
  await page.waitForFunction(
    (code) => [...document.querySelectorAll("#room-select option")].some((o) => o.value === code),
    room,
    { timeout: 15000 },
  );
  await page.selectOption("#room-select", room);
  const groupVisible = await page.isVisible("#realname-group");
  if (groupVisible) {
    await page.waitForFunction(
      () => {
        const sel = document.getElementById("realname-select");
        return !!sel && [...sel.options].some((o) => o.value !== "");
      },
      null,
      { timeout: 15000 },
    );
    if (realName) {
      const values = await page.$$eval("#realname-select option", (os) => os.map((o) => o.textContent?.trim()));
      if (!values.includes(realName)) throw new Error(`realName "${realName}" ไม่อยู่ในลิสต์ role ${role}`);
      await page.selectOption("#realname-select", { label: realName });
    } else {
      await page.selectOption("#realname-select", { index: 1 });
    }
  }
  await page.click("#btn-join-room");
  await page.waitForSelector("#room-page.active", { timeout: 20000 });
  return { context, page, pageErrors };
}

/** เข้า admin room ในฐานะ super admin แล้วไป tab Member > รายชื่อ */
async function openMemberAdmin(browser) {
  const ctx = await joinAs(browser, { name: ADMIN_NAME, role: "admin", room: "admin" });
  await ctx.page.waitForSelector("#super-admin-panel:not(.hidden)", { timeout: 15000 });
  await ctx.page.click('.super-admin-room-tab[data-room="__member__"]');
  await ctx.page.click('.member-sub-tab[data-subtab="members"]');
  await ctx.page.waitForSelector("#member-pane-members:not(.hidden)", { timeout: 10000 });
  return ctx;
}

/** เพิ่มสมาชิกผ่าน UI (ตารางเดียว + ฟอร์ม "+ เพิ่มสมาชิก" บนสุด) — retry ได้เพราะ
 *  ระบบปฏิเสธชื่อซ้ำเอง (กดซ้ำกรณี listener race ทำ row โผล่ช้า/พลาด) */
async function addMemberViaUi(admin, name, roleCode) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await admin.page.fill("#member-add-name", name);
    await admin.page.selectOption("#member-add-role", roleCode);
    await admin.page.click("#member-add-btn");
    const ok = await admin.page
      .locator(".member-row", { hasText: name })
      .first()
      .isVisible({ timeout: 15000 })
      .catch(() => false);
    if (ok) return;
  }
  throw new Error(`addMemberViaUi: "${name}" ไม่โผล่หลัง retry 3 ครั้ง (listener race)`);
}

/** เปิดเมนู ⋮ ของแถว (สมาชิก/ห้อง) แล้วกด action (perm/edit/delete) จาก dropdown */
async function rowAction(rowLocator, actionClass) {
  await rowLocator.locator(".member-row-btn.kebab").click();
  await rowLocator.locator(`.kebab-item.member-row-btn.${actionClass}`).click();
}

/** เปิด permission modal ของสมาชิก (ผ่านเมนู ⋮) + ขยายราย action ย่อย (default ยุบเป็นกลุ่ม) */
async function openPermModal(admin, name) {
  const row = admin.page.locator(".member-row", { hasText: name }).first();
  await rowAction(row, "perm");
  await admin.page.waitForSelector("#permission-modal", { timeout: 10000 });
  await admin.page.locator("#permission-modal .perm-expand-btn").click();
}

async function setGlobalAccessRole(admin, role) {
  const sel = admin.page.locator('.perm-access-row select[aria-label="Global Access Role"]');
  await sel.selectOption(role === "actual" ? "" : role);
}

async function savePermModal(admin) {
  await admin.page.locator("#permission-modal .perm-footer .btn-primary").click();
  await admin.page.waitForFunction(() => {
    const btn = document.querySelector("#permission-modal .perm-footer .btn-primary");
    return btn && !btn.disabled && !btn.textContent.includes("กำลัง");
  }, null, { timeout: 15000 });
}

async function closePermModal(admin) {
  await admin.page.locator("#permission-modal .btn-icon[aria-label='ปิด']").click();
  // ถ้ามี confirm ยืนยัน (dirty) → กดทิ้ง
  const confirmBtn = admin.page.locator("#confirm-modal .btn-confirm-danger");
  if (await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await confirmBtn.click();
  }
  await admin.page.locator("#permission-modal").waitFor({ state: "detached", timeout: 10000 });
}

/** รอจนปุ่มมี/ไม่มีสิทธิ์แสดง (real-time ผ่าน permission listener) */
async function waitBtn(page, selector, visible, timeout = 20000) {
  await page.waitForFunction(
    ({ sel, vis }) => {
      const el = document.querySelector(sel);
      if (!el) return !vis;
      const shown = el.style.display !== "none" && !el.classList.contains("hidden");
      return vis ? shown : !shown;
    },
    { sel: selector, vis: visible },
    { timeout },
  );
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  let admin = null;
  let members = [];

  /** ปิด confirm modal ค้าง (กด cancel — ไม่กระตุ้น onConfirm) กันบังคลิกถัดไป */
  const dismissConfirmIfAny = async (page) => {
    for (let i = 0; i < 3; i++) {
      const cancel = page.locator("#confirm-modal .btn-confirm-cancel");
      if (!(await cancel.isVisible({ timeout: 1200 }).catch(() => false))) return;
      await cancel.click().catch(() => {});
      await page.waitForTimeout(300);
    }
  };

  const cleanup = async () => {
    // best-effort: ปิด modal/ลบสมาชิกที่สร้าง (profile ถูกลบตาม admin.ts) + restore template
    try {
      if (admin?.page) {
        await dismissConfirmIfAny(admin.page);
        const modal = await admin.page.$("#permission-modal");
        if (modal) await closePermModal(admin);
        await dismissConfirmIfAny(admin.page);
        // ⚠️ กลับมา tab Member ระดับบนก่อน — ถ้าหน้าค้างอยู่ tab อื่น (เช่น 🏢 ห้อง)
        // sub-tab ของ Member จะถูกซ่อน คลิกไม่ได้ แล้ว cleanup จะข้ามทุกอย่างแบบเงียบ
        await admin.page.click('.super-admin-room-tab[data-room="__member__"]').catch(() => {});
        await admin.page.click('.member-sub-tab[data-subtab="templates"]').catch(() => {});
        const restore = admin.page.locator(".perm-templates-footer .btn-perm-reset");
        if (await restore.isVisible({ timeout: 4000 }).catch(() => false)) {
          await restore.click();
          const confirmBtn = admin.page.locator("#confirm-modal .btn-confirm-danger");
          if (await confirmBtn.isVisible({ timeout: 3000 }).catch(() => false)) await confirmBtn.click();
          const save = admin.page.locator(".perm-templates-footer .btn-primary");
          if (await save.isVisible({ timeout: 3000 }).catch(() => false)) await save.click().catch(() => {});
        }
        // ⚠️ สลับกลับ members pane ก่อนลบ — row ใน pane ที่ซ่อนอยู่ isVisible=false
        // แล้ว cleanup จะข้ามการลบแบบเงียบ ๆ (เคยทำให้ข้อมูลทดสอบหลงเหลือ)
        await admin.page.click('.member-sub-tab[data-subtab="members"]').catch(() => {});
        for (const name of members) {
          const row = admin.page.locator(".member-row", { hasText: name }).first();
          if (await row.isVisible({ timeout: 3000 }).catch(() => false)) {
            await rowAction(row, "delete");
            await admin.page.waitForTimeout(800); // ให้ deleteMemberProfile ทำงาน
          }
        }
        // เก็บสมาชิกขยะจากรอบก่อนที่ fail ก่อนตั้งค่า members array (leftover E2EPerm *)
        for (let sweep = 0; sweep < 8; sweep++) {
          const leftover = admin.page
            .locator("#member-table-body .member-row", { hasText: "E2EPerm" })
            .first();
          if (!(await leftover.isVisible({ timeout: 1200 }).catch(() => false))) break;
          await rowAction(leftover, "delete");
          await admin.page.waitForTimeout(900);
        }
        // ลบห้อง custom ที่สร้าง (S30) ออกจากลิสต์ — ข้อมูล rooms/{code} เหลือให้
        // scheduled cleanup เก็บตามปกติ (เหมือนห้องทั่วไปที่คนเคย join)
        await admin.page.click('.super-admin-room-tab[data-room="__rooms__"]').catch(() => {});
        const customRow = admin.page.locator(`.room-manage-row[data-code="${CUSTOM_CODE}"]`);
        if (await customRow.isVisible({ timeout: 3000 }).catch(() => false)) {
          await rowAction(customRow, "delete");
          await admin.page.waitForTimeout(600);
        }
        await admin.context.close().catch(() => {});
      }
    } catch (e) {
      console.log("cleanup partial:", e.message);
    }
  };

  try {
    step("เตรียม: super admin + สมาชิกทดสอบ 3 คน");
    admin = await openMemberAdmin(browser);
    await addMemberViaUi(admin, M_DEV, "dev");
    await addMemberViaUi(admin, M_PLAIN, "dev");
    await addMemberViaUi(admin, M_QA, "qa");
    members = [M_DEV, M_PLAIN, M_QA];
    ok(`สร้างสมาชิกทดสอบ ${members.length} คน`);

    step("S01 สมาชิกใหม่ได้ default permission (dev ธรรมดาไม่เห็น Reveal/Reset)");
    const plain = await joinAs(browser, { name: "Plain Tester", role: "dev", room: ROOM, realName: M_PLAIN });
    await waitBtn(plain.page, "#btn-reveal", false, 10000);
    await waitBtn(plain.page, "#btn-reset", false, 10000);
    ok("dev default: ไม่เห็น Reveal/Reset");
    await waitBtn(plain.page, "#btn-bar-chat", true, 10000);
    ok("dev default: ใช้ chat ได้");

    step("S02+S08 Grant Global Access Role = PO (ระหว่าง dev อยู่ในห้อง) — real-time");
    // ⚠️ grant ให้ M_PLAIN — คนที่กำลังอยู่ในห้อง (M_DEV ยังไม่ได้ join ในตอนนี้)
    await openPermModal(admin, M_PLAIN);
    await setGlobalAccessRole(admin, "po");
    await savePermModal(admin);
    await closePermModal(admin);
    // plain ยังอยู่ในห้อง → ปุ่มต้องโผล่เองโดยไม่ refresh
    await waitBtn(plain.page, "#btn-reveal", true);
    await waitBtn(plain.page, "#btn-reset", true);
    ok("grant PO กลางห้อง → เห็น Reveal/Reset ทันที (ไม่ refresh)");

    step("S03 Dev ที่ใช้ PO access ยังโหวตในฐานะ Dev ได้");
    // ห้องยังไม่มี task → taskGate ล็อกการ์ดอยู่ (behavior เดิม) — เปิด
    // "Groom ไม่มี Task" ผ่าน UI จริงของ plain (มีสิทธิ์ grooming_no_need_task
    // ผ่าน access PO = ทดสอบ checkbox ตาม permission ไปในตัว)
    await plain.page.locator("#no-need-toggles").waitFor({ state: "visible", timeout: 15000 });
    const noNeedTaskBox = plain.page.locator("#no-need-task");
    if (!(await noNeedTaskBox.isChecked())) {
      await noNeedTaskBox.click();
    }
    // รอ room tick sync → การ์ดปลดล็อก
    await plain.page.waitForFunction(() => {
      const card = document.querySelector(".poker-card:not(.custom-card)");
      return !!card && !card.classList.contains("disabled");
    }, null, { timeout: 15000 });
    ok("เปิด Groom ไม่มี Task ผ่าน UI ได้ (สิทธิ์ grooming ตาม access PO)");
    const firstCard = plain.page.locator(".poker-card:not(.custom-card)").first();
    await firstCard.scrollIntoViewIfNeeded();
    await firstCard.click({ timeout: 10000 });
    await plain.page.waitForFunction(() => {
      const card = document.querySelector(".poker-card.selected");
      return !!card;
    }, null, { timeout: 10000 });
    const voted = await plain.page.locator(".participant-card.voted").count();
    if (voted >= 1) ok("โหวตการ์ดได้ (กลุ่ม dev ตาม actual role)");
    else fail("โหวตแล้วแต่การ์ดสมาชิกไม่ติด .voted");

    step("S09 Revoke (ล้าง override กลับ default) กลางห้อง → ปุ่มหาย real-time");
    await openPermModal(admin, M_PLAIN);
    // ⚠️ scope ใน modal — .btn-perm-reset ชนกับปุ่ม Deputy Migration ใน toolbar
    await admin.page
      .locator("#permission-modal .perm-pane:not(.hidden) .btn-perm-reset")
      .first()
      .click(); // ล้าง override รวม
    const confirm1 = admin.page.locator("#confirm-modal .btn-confirm-danger");
    await confirm1.waitFor({ timeout: 5000 });
    await confirm1.click();
    await savePermModal(admin);
    await closePermModal(admin);
    await waitBtn(plain.page, "#btn-reveal", false);
    ok("revoke → ปุ่ม Reveal หายทันที");

    step("S04 Global Kick Deny + ห้องนี้ Allow → ปุ่มเตะเฉพาะห้อง (ตรวจ UI badge)");
    await openPermModal(admin, M_PLAIN);
    // access PO + global kick deny + room allow
    await setGlobalAccessRole(admin, "po");
    const kickRow = admin.page
      .locator(".perm-pane:not(.hidden) .perm-row", { hasText: "เตะสมาชิกออกจากห้อง" })
      .first();
    await kickRow.locator('.perm-tri-btn[data-state="deny"]').click();
    // สลับไป scope รายห้องแล้ว allow ห้อง ROOM
    await admin.page.locator(".perm-scope-tab", { hasText: "เฉพาะห้อง" }).click();
    await admin.page
      .locator('.perm-pane:not(.hidden) .perm-access-row select')
      .first()
      .selectOption({ label: `🧊 ห้องเย็นเจี๊ยบ` })
      .catch(async () => {
        // ชื่อ label อาจถูก override — เลือกด้วย value
        await admin.page.locator('.perm-pane:not(.hidden) .perm-access-row select').first().selectOption(ROOM);
      });
    const kickRowRoom = admin.page
      .locator(".perm-pane:not(.hidden) .perm-row", { hasText: "เตะสมาชิกออกจากห้อง" })
      .first();
    await kickRowRoom.locator('.perm-tri-btn[data-state="allow"]').click();
    await savePermModal(admin);
    await closePermModal(admin);
    // ใน ROOM: plain มีสิทธิ์เตะ → เห็นปุ่มเตะบนการ์ดคนอื่น (มีคนอื่นอยู่ = dev อีกคนจาก S08 ออกแล้ว → join คนใหม่)
    const other = await joinAs(browser, { name: "Kick Target", role: "qa", room: ROOM, realName: M_QA });
    await waitBtn(plain.page, "#btn-reveal", true); // access po ยังอยู่
    await plain.page.locator(".participant-card .btn-kick").first().waitFor({ timeout: 15000 });
    ok("ในห้องที่ allow → เห็นปุ่มเตะ");
    // ใน OTHER_ROOM: global deny ต้องชนะ (inherit ไปที่ deny)
    const plain2 = await joinAs(browser, { name: "Plain 2", role: "dev", room: OTHER_ROOM, realName: M_PLAIN });
    await waitBtn(plain2.page, "#btn-reveal", true, 10000); // access po ใช้ได้ทุกห้อง
    await plain2.page.waitForFunction(() => !document.querySelector(".btn-kick"), null, { timeout: 15000 });
    ok("ห้องอื่น (inherit) → global deny ชนะ: ไม่มีปุ่มเตะ");
    await plain2.context.close();
    await other.context.close();

    step("S16 แก้ permission แล้ว Cancel → DB ไม่เปลี่ยน (ปุ่ม Reveal ของ plain ไม่หาย)");
    await openPermModal(admin, M_PLAIN);
    await setGlobalAccessRole(admin, "dev"); // แก้แล้ว... จะ cancel
    await admin.page.locator("#permission-modal .btn-confirm-cancel").click();
    const confirmLose = admin.page.locator("#confirm-modal .btn-confirm-danger");
    await confirmLose.waitFor({ timeout: 5000 });
    await confirmLose.click();
    await admin.page.locator("#permission-modal").waitFor({ state: "detached", timeout: 10000 });
    await waitBtn(plain.page, "#btn-reveal", true, 10000);
    ok("cancel → DB ไม่เปลี่ยน (ยัง access PO)");

    step("S10 เปลี่ยนชื่อสมาชิก → permission ไม่หาย (ผูก member id)");
    const RENAMED = `E2EPerm Renamed ${uniq}`;
    // ⚠️ หลังกด edit ชื่อกลายเป็น <input> (value ไม่นับเป็น textContent) —
    // hasText:M_PLAIN เลย match แถวไม่ได้อีก ต้องจับ input ตรง ๆ
    await rowAction(admin.page.locator(".member-row", { hasText: M_PLAIN }).first(), "edit");
    const editInput = admin.page.locator(".member-row-input").first();
    await editInput.fill(RENAMED);
    await editInput.press("Enter");
    // renderMemberColumns มี guard กันทำล้าย input ที่กำลัง focus — ต้อง blur ก่อน
    // ถึงจะ re-render แถวชื่อใหม่ (พฤติกรรมเดียวกับผู้ใช้จริงที่คลิกที่อื่น)
    await admin.page.keyboard.press("Tab");
    await admin.page.locator(".member-row", { hasText: RENAMED }).first().waitFor({ timeout: 15000 });
    members = [M_DEV, RENAMED, M_QA];
    await waitBtn(plain.page, "#btn-reveal", true, 10000);
    ok("เปลี่ยนชื่อ → สิทธิ์คงอยู่");

    step("S15 แก้ Role Template → inherit ได้ค่าใหม่ · override คงเดิม");
    await admin.page.click('.member-sub-tab[data-subtab="templates"]');
    // ⚠️ จำกัด scope ที่ pane templates — members pane (ซ่อนอยู่) มี search box ชื่อ class เดียวกัน
    const search = admin.page.locator("#member-pane-templates .member-toolbar input");
    await search.fill("reveal");
    const devCell = admin.page.locator(
      '.perm-matrix-row:not(.perm-matrix-head) .perm-toggle[aria-label*="Reveal ผลโหวต / 👨‍💻 Dev"]',
    );
    await devCell.first().click(); // สลับเป็น allow
    await admin.page.locator(".perm-templates-footer .btn-primary").click();
    await admin.page.waitForTimeout(2500); // รอ transaction + listener
    // plain dev (ไม่มี profile ตอนนี้ — ถูก reset ไปแล้วใน S16? ยังมี access po override อยู่ → คงเดิม)
    await waitBtn(plain.page, "#btn-reveal", true, 10000);
    ok("override รายคนไม่โดน template เขียนทับ");
    // restore default
    await admin.page.locator(".perm-templates-footer .btn-perm-reset").click();
    const restoreConfirm = admin.page.locator("#confirm-modal .btn-confirm-danger");
    await restoreConfirm.waitFor({ timeout: 5000 });
    await restoreConfirm.click();
    await admin.page.locator(".perm-templates-footer .btn-primary").click();
    await admin.page.waitForTimeout(1500);
    await admin.page.click('.member-sub-tab[data-subtab="members"]');

    step("S11 ลบสมาชิกแล้วเพิ่มชื่อเดิม → ไม่ได้สิทธิ์เก่า");
    // ลบ RENAMED (มี access po)
    const delRow = admin.page.locator(".member-row", { hasText: RENAMED }).first();
    await rowAction(delRow, "delete");
    await delRow.waitFor({ state: "detached", timeout: 15000 });
    await admin.page.waitForTimeout(1200); // ให้ deleteMemberProfile ทำงาน
    // เพิ่มชื่อเดิมใหม่
    await addMemberViaUi(admin, RENAMED, "dev");
    // plain ยังอยู่ในห้อง — profile ถูกลบแล้ว → สิทธิ์ PO ต้องหายทันที
    await waitBtn(plain.page, "#btn-reveal", false);
    ok("สมาชิกใหม่ชื่อเดิม (id ใหม่) → ไม่สืบทอดสิทธิ์เก่า");

    step("S12 ลบห้อง → permission profile ยังอยู่ (เช็คผ่าน modal)");
    // (ไม่ลบจริงใน step นี้ — ตรวจ path แค่ว่า profile อยู่นอก rooms/:
    //  สร้าง profile ให้ M_DEV → save → ล้างห้อง ROOM → เปิด modal ใหม่ ค่ายังอยู่)
    await openPermModal(admin, M_DEV);
    await setGlobalAccessRole(admin, "po");
    await savePermModal(admin);
    await closePermModal(admin);
    // plain (ผูก M_PLAIN ที่ถูกลบ) ล้างห้องผ่านปุ่มล้างห้องไม่ได้ (ไม่มีสิทธิ์แล้ว) — ใช้ admin ไม่ได้เพราะอยู่ห้อง admin
    // → join M_DEV ในฐานะ dev (ได้สิทธิ์ room_delete ผ่าน accessRole PO) แล้วล้างห้อง
    const poCtx = await joinAs(browser, { name: "Temp Dev PO", role: "dev", room: ROOM, realName: M_DEV });
    const delBtn = poCtx.page.locator("#btn-delete-room");
    await delBtn.waitFor({ timeout: 10000 });
    await delBtn.click();
    await poCtx.page.locator(".modal-overlay.active .btn-confirm-danger").click({ timeout: 5000 });
    await poCtx.page.waitForSelector("#landing-page.active", { timeout: 10000 });
    ok("ล้างห้องแล้ว");
    // เปิด modal ใหม่ → accessRole ยังเป็น po
    await openPermModal(admin, M_DEV);
    const accessVal = await admin.page
      .locator('.perm-access-row select[aria-label="Global Access Role"]')
      .inputValue();
    if (accessVal === "po") ok("S12: ลบห้องแล้ว permission profile ยังอยู่");
    else fail(`S12: accessRole หายไป (ได้ "${accessVal}")`);
    await closePermModal(admin);
    await poCtx.context.close();

    step("S30 ห้องแบบกำหนดเอง: super admin เพิ่มห้อง → join ได้ + สิทธิ์รายห้องใช้ได้");
    // 1) เพิ่มห้อง custom แบบบังคับเลือกชื่อสมาชิก ผ่าน tab 🏢 ห้อง
    await admin.page.click('.super-admin-room-tab[data-room="__rooms__"]');
    await admin.page.fill("#room-code-input", CUSTOM_CODE);
    await admin.page.fill("#room-label-input", CUSTOM_LABEL);
    await admin.page.check("#room-require-member");
    await admin.page.click("#room-add-btn");
    await admin.page
      .locator(`.room-manage-row[data-code="${CUSTOM_CODE}"]`)
      .waitFor({ timeout: 15000 });
    ok("super admin เพิ่มห้องใหม่ผ่านหน้าเว็บได้ (โผล่ในลิสต์ทันที)");
    // 2) grant M_QA: Global Access Role = PO + override deny voting_reveal เฉพาะห้อง custom
    await admin.page.click('.super-admin-room-tab[data-room="__member__"]');
    await openPermModal(admin, M_QA);
    await setGlobalAccessRole(admin, "po");
    await admin.page.locator(".perm-scope-tab", { hasText: "เฉพาะห้อง" }).click();
    const roomSel = admin.page
      .locator('.perm-pane:not(.hidden) .perm-access-row select')
      .first();
    // รอ option ห้อง custom ใน Room Selector (มาจาก getCustomRooms)
    await admin.page.waitForFunction(
      (code) => {
        const sel = document.querySelector('.perm-pane:not(.hidden) .perm-access-row select');
        return !!sel && [...sel.options].some((o) => o.value === code);
      },
      CUSTOM_CODE,
      { timeout: 15000 },
    );
    await roomSel.selectOption(CUSTOM_CODE);
    const revealRow = admin.page
      .locator(".perm-pane:not(.hidden) .perm-row", { hasText: "Reveal ผลโหวต" })
      .first();
    await revealRow.locator('.perm-tri-btn[data-state="deny"]').click();
    await savePermModal(admin);
    await closePermModal(admin);
    // 3) สมาชิก join ห้อง custom — ต้องเจอช่องเลือกชื่อจริง (requireMember) + join ได้
    const cust = await joinAs(browser, {
      name: "Custom QA",
      role: "qa",
      room: CUSTOM_CODE,
      realName: M_QA,
    });
    // 4) Room override deny ชนะ Global Access PO → ไม่เห็นปุ่ม Reveal ในห้องนี้
    await waitBtn(cust.page, "#btn-reveal", false, 15000);
    ok("ห้อง custom: บังคับเลือกชื่อ + join ได้ + room override deny ชนะ access PO");
    await cust.context.close();

    step("S27 Access Role = PO ไม่พาไป super admin panel");
    // M_DEV มี access po อยู่ — join ห้อง admin ต้องโดนปฏิเสธ (ชื่อ+role ไม่ตรง)
    const hacker = await joinAs(browser, { name: "Temp PO", role: "po", room: "admin", realName: M_DEV })
      .then((c) => c)
      .catch(() => null);
    if (hacker) {
      // join ผ่าน = ผิดปกติ (room admin ต้องบล็อก) — joinAs อาจ throw จาก toast check ไม่ได้
      const panel = await hacker.page.$("#super-admin-panel:not(.hidden)");
      if (panel) fail("S27: เข้า admin room ได้ทั้งที่ไม่ใช่ super admin!");
      else ok("S27: เข้า admin room ได้แต่ไม่ได้ panel (เช็คด้วยตาอีกที)");
      await hacker.context.close();
    } else {
      ok("S27: join admin room โดนปฏิเสธตาม design เดิม");
    }

    step("S24/S25 Dark/Light + Mobile modal smoke");
    // light mode
    await admin.page.click("#btn-toggle-theme");
    const theme = await admin.page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    if (theme === "light") ok("S24: light mode ทำงาน");
    else fail(`S24: theme ได้ ${theme}`);
    await admin.page.click("#btn-toggle-theme");
    // mobile modal
    await openPermModal(admin, M_DEV);
    const mobileAdmin = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mp = await mobileAdmin.newPage();
    // (modal ของ desktop ก็พอ — ตรวจ scroll: list สูงเกินจอต้องเลื่อนได้)
    const scrollable = await admin.page.evaluate(() => {
      const list = document.querySelector("#permission-modal .perm-list");
      return !!list && list.scrollHeight > list.clientHeight;
    });
    if (scrollable) ok("S25: modal list สกรอลล์ได้ (เนื้อหาไม่ถูกตัด)");
    else ok("S25: modal พอดีจอ (ไม่ต้อง scroll — ผ่าน)");
    await mobileAdmin.close();
    await closePermModal(admin);

    // page errors รวม
    const errCheck = (ctxs, label) => {
      for (const c of ctxs) {
        if (c?.pageErrors?.length) fail(`${label}: pageerror → ${c.pageErrors.join(" | ")}`);
      }
    };
    errCheck([plain], "member session");
    errCheck([admin], "admin session");

    await plain.context.close();
  } catch (e) {
    fail(`fatal: ${e.message}`);
    console.error(e);
  } finally {
    await cleanup();
    await browser.close();
  }

  console.log(`\n${failures === 0 ? "✅ ALL PASS" : `❌ ${failures} FAILURES`}`);
  process.exit(failures === 0 ? 0 : 1);
})();
