# Scrum Poker — Project Context

> Architecture diagrams (Mermaid) อยู่ที่ `docs/architecture.md`

## Tech Stack
- **Vanilla TypeScript** (no framework) — DOM manipulation via `document.getElementById`, `createElement`
- **Vite 6.3+** — dev server + build (`src/` root, `dist/` output)
- **Firebase RTDB** — real-time database (region: asia-southeast1)
- **Firebase Anonymous Auth** — auto sign-in, no login form
- **pnpm** — package manager
- Only 1 runtime dep: `firebase`

## Source Files (`src/`)
| File | Purpose |
|------|---------|
| `src/app.ts` | Entry point: `init()` + `bindEvents()` — thin orchestrator |
| `src/types.ts` | All TypeScript interfaces (User, RoomData, ChatMessage, etc.) |
| `src/constants.ts` | CARDS, EMOJIS, APP_VERSION, TOAST_DURATION, etc. |
| `src/state.ts` | Shared mutable state object (`state.currentRoom`, `state.currentUser`, etc.) + `isPO()` + `isRoomAdmin()` (PO + deputy เช่น Dev Cing: สิทธิ์เหมือน PO ทุกอย่างในห้อง — ตั้งค่า, reveal/reset/unlock, เตะ, โหมด groom/pre, บันทึก ClickUp, ลบห้อง, ล้างประวัติ/ตัวนับพูด — ตาม realName/uid จาก constants) |
| `src/dom.ts` | DOM element references + `$()` helper |
| `src/utils.ts` | Pure helpers: `escapeHtml`, `formatChatTime` |
| `src/ui.ts` | Theme, toast, settings modal, firework effect |
| `src/auth.ts` | Firebase auth, version check, auto-rejoin from URL |
| `src/room.ts` | Room lifecycle: join/leave/listen/delete, auto-unlock timer, beforeunload |
| `src/roomReset.ts` | Logic กลางล้างรอบโหวตทั้งห้อง (โหวต/reveal/lock/ลำโพง/speakerCounts) — ใช้ร่วมระหว่างปุ่ม Reset (voting) กับเคลียร์ task (clickup) |
| `src/voting.ts` | Card rendering, vote actions, participant grouping, results, `pickSpeakers` |
| `src/chat.ts` | Chat init/destroy, messages, typing indicator, emoji picker, reply |
| `src/reactions.ts` | Live floating reactions, message reactions, quick reaction popups |
| `src/members.ts` | Member registry (`members/` node): listener + cache (hydrate จาก localStorage ทันทีตอนโหลด + retry/watchdog ถ้า listener ค้าง), CRUD, name lookup per role, `getMemberById`/`getMemberIdByName` (permission อ้างอิง member ID) |
| `src/customRooms.ts` | ห้องแบบกำหนดเอง (`settings/customRooms` — super admin เพิ่ม/ลบผ่านหน้าเว็บ ไม่ต้อง deploy): listener + cache แบบเดียวกับ members, `syncRoomSelect` เติม dropdown หน้าแรก, `isRealNameRoom` (ห้องเดิม + custom ที่ติ๊กบังคับเลือกชื่อ), validation รหัสห้อง |
| `src/poReminderMascot.ts` | Component มอนสเตอร์ม่วงโผล่ซ้ายล่างเตือน PO ให้ดึง Task (leaf module — DOM lazy ครั้งเดียว, cycle แสดง/ซ่อน 5 วิ ทำใน CSS ล้วน) · eligibility คุมที่ clickup.ts (`isTaskRequiredActive` — เงื่อนไขเดียวกับแถบเตือน + โลโก้ pulse) |
| `src/permissions/` | 🛡️ Member Permission Management: `types.ts` (type ทั้งหมด) · `registry.ts` (38 permission keys + audited defaults — single source of truth) · `resolver.ts` (pure resolver 6 ระดับ) · `store.ts` (Firebase adapter + transaction save + audit) · `session.ts` (`can()` API + real-time + legacy deputy cutover) · `adminUi.ts` (modal/matrix/audit/migration UI) · `migration.ts` (deputy migration dry-run/idempotent/cutover) |
| `src/couponCalc.ts` | คูปองส่วนลด TA — engine คำนวณ + validation 17 ข้อ (pure module พอร์ตสูตร Excel coupon-uat/references, ไม่แตะ DOM/Firebase) |
| `src/couponTestdata.ts` | Test Cases 24 เคส + expected values จากไฟล์ Excel "UAT คูปองส่วนลด TA(BOTH).xlsx" |
| `src/couponUat.ts` | หน้า Coupon UAT: เครื่องคำนวณ + test runner — tab ใน Super Admin Panel + standalone `?coupon=1` (มิเรอร์ pattern qaTool.ts) |
| `src/firebase.ts` | Firebase SDK init + re-exports |
| `src/index.html` | SPA: landing page + room page (chat panel, bottom bar, floating reactions) |
| `src/style.css` | Full CSS: dark/light themes, responsive, animations |
| `src/__tests__/` | Vitest: unit (utils, permissions) + DOM integration (updateUI/renderCards ผ่าน happy-dom + mock Firebase) |
| `e2e/features.e2e.mjs` | Playwright E2E (req reminders/wheel/wording) — รันกับ dev server + ห้อง Cold, ล้างห้องอัตโนมัติ |

## Key Commands
- `pnpm dev` or `npx vite --host` — dev server
- `npx tsc --noEmit` — type check
- `pnpm build` or `npx vite build` — production build to `dist/`
- `pnpm test` — unit + integration tests (vitest) · `pnpm test:watch` — watch mode
- `pnpm test:e2e` — Playwright E2E ฟีเจอร์ห้อง (ต้องรัน dev server :5173 ก่อน — ใช้ห้อง Cold)
- `pnpm test:e2e:save` — Playwright E2E บันทึก ClickUp ครบวงจร (ต้องมี dev server + backend :3000 + token; สร้างการ์ด `[E2E-TEST]` ใน Kitsune Sprint แล้วลบคืนตอนจบ)
- `pnpm test:e2e:noneedtest` — Playwright E2E No Need Test (tag + comment format + ไม่แตะ QA field; self-cleaning เหมือนชุด save)
- `pnpm test:e2e:perms` — Playwright E2E ระบบสิทธิ์ (✅ รันผ่าน 2026-11-28 · เขียน `admin/memberPermissions` จริงในห้องทดสอบ + self-cleaning · ถ้า port 5173 ถูกยึด: รัน dev ที่ 5174 แล้วส่ง `E2E_BASE_URL=http://localhost:5174`)
- `firebase deploy` — deploy to Firebase Hosting (prod)

## Coupon UAT assets (coupon-uat/)
- `references/UAT คูปองส่วนลด TA(BOTH).xlsx` — ต้นฉบับสูตร/เคส UAT (3 ชีต: Coupon UAT · คู่มือคำนวณส่วนลด · **coupon automate** = ข้อมูล E2E 46 เคส แบ่งเป็น E2E-01–25 เคส UAT เดิม + E2E-26–42 เคส automation (validation/ขอบเป๊ะ/Min-Max/สัดส่วน 0/หารศูนย์/rounding) + UI-1–4 กติกาล็อก-ซ่อนฟิลด์ — หัวคอลัมน์ใส่ id ฟิลด์ฟอร์มจริง เช่น `[coupon-p1-premium]`)
- `references/coupon automate.xlsx` — mini 1 ชีต (สูตร+สี+freeze) สำหรับ import เข้า Google Sheets · `references/coupon automate.csv` — เวอร์ชัน fallback (สูตรเป็น "=..." แต่ไม่มีสี)
- `tools/gen-coupon-automate.mjs` — generator สร้างทั้ง 3 ไฟล์: ชีต "coupon automate" ใน xlsx หลัก (backup อัตโนมัติที่ `tools/backup/` + กันรันซ้ำ — รันซ้ำต้อง restore จาก backup ก่อน) + mini xlsx + CSV · **คอลัมน์ A–AS = โครง/สูตร/style id เดียวกับชีต Coupon UAT 1:1** (สูตรยกจาก master row 5 รวมแพตช์ Min Purchase 2026-10-27, cached values จาก engine, สีจาก styles เดิม, เว้นแถวว่างคั่น 8 กลุ่มเคส) · AT = หมายเหตุ E2E/UI assertion · sanity เทียบ 25 เคส UAT กับ Excel ก่อนเขียนทุกครั้ง · แก้/เพิ่มเคส: แก้ array `EXTRA` / `UI_RULES` / `GROUPS` แล้วรัน `node gen-coupon-automate.mjs` ใน `tools/`

## Backend (ClickUp proxy — backend/)
- Express thin proxy: local `cd backend && node server.js` (:3000) · prod = Firebase Cloud Function `api` (asia-southeast1)
- Setup: `pnpm install` ที่ root ครั้งเดียว — backend เป็น workspace package (ดู `pnpm-workspace.yaml` → `packages: [backend]`)
- คัดลอก `backend/.env.example` → `backend/.env` แล้วใส่ `CLICKUP_API_TOKEN` (ไม่มี token = backend รันได้แต่ route ClickUp ทุกตัวพัง)
- `node backend/clickup-smoke.js` — E2E ดึง task จริง (ต้องมี dev server + backend + token; browser หาอัตโนมัติจาก ms-playwright)
- `cd backend && npm test` — backend integration tests (node:test + mock ClickUp API บน 127.0.0.1 ผ่าน `CLICKUP_API_BASE` — ไม่ยิง ClickUp จริง)

## Module Dependencies
```
types.ts ← constants.ts, state.ts, voting.ts, room.ts, chat.ts, auth.ts
constants.ts ← state.ts (isRoomAdmin deputy config), ui.ts, auth.ts, room.ts, voting.ts, chat.ts
state.ts ← ui.ts, auth.ts, room.ts, voting.ts, chat.ts, reactions.ts
dom.ts ← ui.ts, auth.ts, room.ts, voting.ts, chat.ts, reactions.ts, app.ts
firebase.ts ← ui.ts, auth.ts, room.ts, voting.ts, chat.ts, reactions.ts
utils.ts ← ui.ts, room.ts, voting.ts, chat.ts, reactions.ts, clickup.ts (buildGroomingComment = pure, test ได้)
roomReset.ts ← voting.ts, clickup.ts (ไฟล์กลาง — กัน cycle เพราะ clickup ห้าม import voting)
members.ts ← admin.ts, app.ts, room.ts, wheel.ts
couponCalc.ts ← couponTestdata.ts, couponUat.ts (pure — ไม่พึ่งโมดูลอื่น)
couponUat.ts ← admin.ts, app.ts
reactions.ts ← chat.ts
chat.ts ← room.ts, voting.ts, app.ts
voting.ts ← room.ts, clickup.ts (renderTaskBanner/updateTaskRequiredReminder)
room.ts ← auth.ts, app.ts
app.ts ← everything (orchestrator)
```

## Firebase RTDB Data Model
```
rooms/{roomId}/
  createdAt, revealed, locked, autoUnlockSeconds, revealTime, drinkers
  users/{uid}/ — name (ชื่อเล่น), realName (ชื่อจริงจาก member list, nullable), memberId (push key ของ member, nullable — ใช้อ้างอิง permission), role, vote, online, lastSeen
  messages/{pushId}/ — text, senderName, senderUid, senderRole, type ("user"|"system"), timestamp, replyTo
    reactions/{emoji}/{uid} — senderName (toggle on/off)
  typing/{uid}/ — name, timestamp
  liveReactions/{pushId}/ — emoji, senderName, senderUid, timestamp

members/{pushId}/ — name, role ("po"|"dev"|"qa"|"ux")  ← ถาวร อยู่นอก rooms/ (รอด clear-all)

settings/customRooms/{code} — label, requireMember  ← ห้องที่ super admin เพิ่มเอง (ถาวรเหมือน members)

admin/  ← สิทธิ์ทั้งหมดอยู่นอก rooms/ = รอดการล้างห้อง/clear-all/scheduled cleanup
  rolePermissions/{po|dev|qa|ux}/{permissionKey} — sparse template override (default = audited ใน registry.ts) + _updatedAt/_updatedBy (concurrency guard — reader ต้องกรอง key _*)
  memberPermissions/{memberId}/ — accessRole ("po"|"dev"|"qa"|"ux"|"actual", ไม่มี=ตาม actual) + global/{key} (explicit override) + rooms/{roomId}/accessRole + overrides/{key} + updatedAt/updatedBy/schemaVersion
  permissionAuditLogs/{pushId}/ — audit ทุกการเปลี่ยนสิทธิ์ (actor=session reference)
  permissionMigrations/deputy/completedAt — legacy deputy cutover flag
```

## Features
- **Rooms**: 6 squad rooms (Kitsune, Phoenix, Raiju, UX/UI, Cold, ColdJiab) + **ห้องแบบกำหนดเอง** — super admin จัดการทุกอย่างผ่าน back-office (หน้า 🏢 ห้อง) ไม่ต้อง deploy: เพิ่ม/แก้ชื่อ/ล็อค/ลบ ได้**ทั้งห้องเดิมและห้อง custom** · โผล่ใน dropdown หน้าแรก/sidebar/Room Selector ของสิทธิ์แบบ real-time · override เก็บที่ `settings/customRooms/{code}` (`label` แก้ชื่อ, `deleted:true` ซ่อนห้องเดิม — กู้คืนได้จากหัวข้อ "ห้องที่ซ่อน", `requireMember` custom เท่านั้น) · รายชื่อห้องรวม override ผ่าน `effectiveManagedRooms()` · join ถูกบล็อคถ้าห้องถูกล็อค/ซ่อน (เช็ค cache + get ใน `doJoinRoom`)
- **🔒 ล็อคห้อง**: super admin ล็อคห้องได้ทุกห้อง (เดิม+custom) จากเมนู ⋮ ในหน้า 🏢 ห้อง — เก็บที่ `settings/roomLocks/{code}` · ล็อคแล้ว**ทุกคน join ไม่ได้** (เช็ค 2 ชั้น: cache + get ตรงใน `doJoinRoom`) · chip 🔒 แสดงในตารางห้อง real-time
- **↕️ ลำดับห้อง (drag & drop)**: ลากสลับรายการห้องใน sidebar ของ back-office ได้ — เก็บที่ `settings/roomOrder` (array ของ code ทุกห้อง) · ใช้ทุกที่ผ่าน `orderManagedRooms()`: sidebar, dropdown หน้าแรก (`reorderRoomSelectOptions` ใน app.ts — placeholder บนสุด/Admin ท้ายสุด), Room Selector ใน modal สิทธิ์ · ห้องที่ไม่อยู่ในลำดับ (ใหม่/Wheel) ต่อท้ายตามลำดับเดิม
- **Real Name (ClickUp identity)**: ฟอร์มหน้าแรก = ชื่อในวงการ + Role + ชื่อสำหรับระบุตัวตนใน ClickUp (dropdown กรองตาม role จาก member list — บังคับเฉพาะ Kitsune/Phoenix/Raiju/UXUI/Cold/ColdJiab; Wheel/TQM1/TQM2/admin ใช้ฟอร์มเดิม) → ClickUp attendees ใช้ `realName ?? name`, ห้อง poker/wheel ในห้อง poker แสดงชื่อเล่น, ห้อง Wheel แสดงชื่อจริงจาก member list
- **Back-Office (super admin — admin room)**: sidebar navy ซ้าย (โปรไฟล์ + เมนูแบ่ง section: จัดการ / ฟีเจอร์ห้อง / เครื่องมือ / ตั้งค่า) + เนื้อหาขวาเป็นการ์ด — item เมนูใช้ class `.super-admin-room-tab` + `data-room` เดิม (E2E ผูกอยู่)
  - **👥 สมาชิก**: ตารางเดียว (ชื่อ/Role/สิทธิ์/⋮) + filter ค้นหา+role+สิทธิ์ + ฟอร์ม "+ เพิ่มสมาชิก" (ชื่อ+role dropdown) · ทุก action ผ่านเมนู ⋮ (จัดการสิทธิ์/แก้ชื่อ/ลบ) — item ใน kebab คง class เดิม (`.member-row-btn.perm/.edit/.delete`) · sub-tabs: รายชื่อ+สิทธิ์ / Role Templates / Audit Logs
  - **🏢 ห้อง**: ตารางห้อง + ฟอร์มเพิ่ม + ⋮ (ล็อค/ปลดล็อคทุกห้อง · แก้ชื่อ+สลับบังคับเลือกชื่อ+ลบ เฉพาะ custom)
  - **⚙️ การตั้งค่าระบบ**: หน้าเต็ม (ย้ายจาก settings modal) — การ์ดโป๊กเกอร์ทุกห้อง · เวลาเคลียร์ข้อมูลอัตโนมัติ · เคลียร์ทุกห้อง · DB report · ปุ่ม ⚙️ มุมขวาบนถูกซ่อนเฉพาะห้อง admin (ห้อง poker ยังใช้ gear สำหรับ room settings ของ PO)
- **Member list (super admin)**: เก็บถาวรที่ `members/` ไม่โดนลบตอนเคลียร์ข้อมูลทั้งหมด; `mk` (Monkey King) เป็น bucket ทีมสำหรับห้อง Wheel เท่านั้น ไม่ใช่ role จริง (คนหนึ่งมี entry ซ้อนหลาย role; All ใน wheel dedupe ชื่อ); แก้/ลบระหว่างเซสชัน คนในห้องใช้ชื่อ snapshot จนจบเซสชัน; ห้อง Wheel ดึง entries จากตรงนี้แยกตาม role (dropdown All/PO/Dev/QA/UX/UI/Monkey King) และ**ไม่แสดง section ดึง task ClickUp**
- **Roles**: PO (admin), Dev, QA, UX/UI — PO can reveal/reset/delete
- **No Need checkboxes (admin ของห้อง)**: ผูกกับ task ปัจจุบัน (default unchecked + disabled จนกว่าจะดึง task, reset เมื่อดึงใหม่/เคลียร์/บันทึกจบรอบ — sync ทั้งห้องผ่าน `rooms/{roomId}/<flag>`):
  - **No Need Test** (`noNeedTest`) — ตัด QA: การ์ดล็อค + เคลียร์ point QA + reveal/save ไม่นับ QA + comment "QA: no need test" + **ติด tag "no need test" ใน ClickUp**
  - **No Need Dev** (`noNeedDev`) — เหมือนกันแต่ฝั่ง Dev + comment "Dev: no need dev" + **ไม่ติด tag** (backend ไม่เขียน/ไม่ทับ Dev custom field เมื่อส่ง `dev: null`)
  - **No Need UX/UI** (`noNeedUx`) — เหมือนกันแต่ฝั่ง UX/UI (ไม่มีผลกับ ClickUp — UX ไม่มี custom field) + **ไม่ติด tag**
  - ตอนติ๊ก: เคลียร์ point ของ role นั้นทันที (atomic กับการเขียน flag) · deputy (Dev Cing) ก็ถูกล็อคการ์ดเมื่อ No Need Dev ทำงาน (โหวตในฐานะ dev)
- **Voting**: 12 predefined cards + custom input, real-time via Firebase
- **Results**: Average per role, consensus check, speaker picker (min/max voter per group)
- **Chat Panel**: Side panel (right), real-time messages, typing indicator, system messages (join/leave/reveal/reset)
- **Reply/Quote**: Reply to specific messages, shows reference above bubble
- **Emoji Picker**: 40 emojis in chat input + bottom bar react picker
- **Message Reactions**: Quick reactions (👍❤️😂🤔🎉🔥) on each message, toggle on/off, real-time badges
- **Floating Reactions**: Bottom bar React → emoji floats up from bottom-left with sender name, visible to all users
- **Bottom Bar**: Fixed bar with Chat + React buttons, unread badge on Chat
- **Auto-unlock**: Timer after reveal, configurable per room
- **Themes**: Dark (default) / Light toggle

## Member Permission Management (ระบบสิทธิ์) — AI อ่านก่อนแตะเรื่องสิทธิ์
> อัปเดต 2026-11-28: สิทธิ์ในห้อง poker ทุก action กำกับด้วย **Permission Engine** (`src/permissions/`) —
> super admin จัดการผ่านหน้าเว็บ (Super Admin Panel > Member) โดยไม่ต้องแก้โค้ด/deploy
> เอกสารเต็ม: `docs/member-permission-implementation.md`

**แนวคิดหลัก:**
- **Actual Role** (po/dev/qa/ux ตอน join) = การจัดกลุ่มโหวต/คะแนน/ClickUp/No Need — ไม่มีวันถูก access role เปลี่ยน
- **Access Role** (po/dev/qa/ux/actual) = permission template เท่านั้น — ตั้งได้ทั้ง Global + Per-Room
- **Override ราย action** (Inherit/Allow/Deny) ทั้ง Global + Per-Room — เก็บเฉพาะ explicit (reset = ลบ key)
- ลำดับ resolve (สูงสุดชนะ): Room Override → Global Override → Room Access Role → Global Access Role → Actual Role Template → Audited Default (`resolver.ts`)
- **การโหวตใช้ actual role template เป็นฐานเสมอ** (`actualRoleOnly`) — Dev ที่ใช้ access PO ยังโหวตในฐานะ Dev; จำกัดได้ผ่าน override ราย action เท่านั้น
- ผูก **Member ID** (push key ของ `members/`) ไม่ใช่ชื่อ — เปลี่ยนชื่อสิทธิ์ไม่หาย · ลบสมาชิกแล้วเพิ่มชื่อเดิม (id ใหม่) ไม่สืบทอดสิทธิ์

**ใช้ยังไง (สำหรับ AI เวลาเพิ่ม/แก้ฟีเจอร์):**
1. เพิ่ม action ใหม่ → เพิ่ม entry ใน `src/permissions/registry.ts` (key + category + default 4 role — ถอดจากพฤติกรรมเดิม) + เพิ่ม key ใน `PermissionKey` union (`types.ts`)
2. ที่จุดใช้งาน (UI render + handler) เรียก `can("your_key")` จาก `src/permissions/session.ts` — ทั้งสองที่ ห้ามซ่อนปุ่มอย่างเดียว
3. สิทธิ์เปลี่ยนแบบ real-time: `onPermissionsChanged` ทำ UI refresh ให้แล้ว (room.ts ต่อกับ `rerenderFromLastRoomData` + `applyFeatureFlags`) — handler ตรวจสิทธิ์ใหม่ทุกครั้งที่กดอยู่แล้ว

**หมายเหตุสิทธิ์ซ้อนกัน (ยังใช้ต่อ):** Room Feature Flags (`rooms/{roomId}/features`) + Super Admin Feature Restrictions (`admin/featurePermissions`) ยังทำงานเหมือนเดิม — permission ของสมาชิกอนุญาตแล้วก็ยังต้องผ่าน feature ของห้อง (เช่น ClickUp ปิด = ใช้ไม่ได้แม้มีสิทธิ์ save) · "สิทธิ์เปิด feature" (settings_toggle_*) กับ "สิทธิ์ใช้ feature" เป็นคนละ key

**Legacy Deputy (Cing) — สถานะ cutover:**
- `PO_DEPUTY_REAL_NAMES`/`PO_DEPUTY_UIDS` ยังอยู่ใน `src/constants.ts` — deputy ที่**ยังไม่มี permission profile** ใช้สิทธิ์ผ่าน legacy path (= accessRole PO เสมือน) เพื่อความเข้ากันได้
- พอมี profile แล้ว legacy ถูกเพิกเฉย → **revoke/แก้สิทธิ์ deputy ทำผ่านหน้าเว็บได้เลย** (ปุ่มโล่ใน Super Admin > Member > รายชื่อ)
- ย้ายของเดิมทั้งหมด: ปุ่ม "🔄 Deputy Migration" (Dry Run → Migrate → Complete Cutover) ใน Super Admin > Member — หลัง cutover ปิด legacy path ทั้งระบบ (ถอด constants ได้ใน commit ถัดไป)
- `isPO()`/`isRoomAdmin()` เหลือใช้เป็น business-logic helper (เช่น grouping) เท่านั้น — **ห้ามใช้เป็น gate สิทธิ์ของฟีเจอร์ใหม่ ให้ใช้ `can()`**

**Super Admin** (`isSuperAdmin` — ชื่อ admin889 + role admin + ห้อง admin) เป็นระบบแยก: Access Role = PO **ไม่มีสิทธิ์เข้า panel/แก้ template ได้** (ไม่มี permission key ไหนแตะ)

## Architecture Patterns
- **⚠️ CSS modal trap**: `.modal-content` (max-width 380px) อยู่**ท้าย** style.css เสมอ — modal ที่ต้องกว้างกว่านั้น ใช้ selector 2 class (`.modal-content.xxx-content`) ตอน override ไม่งั้น `max-width: 380px` ทับ `width:` แบบเงียบ ๆ (เคยทำ Permission Modal ตั้ง 720px แต่โดนบีบเหลือ 380px จริง)
- Shared state via `state` object in `state.ts` (no state library)
- `onValue()` for room data, `onChildAdded` + `onChildChanged` for chat messages
- `onDisconnect()` for presence (online status + typing cleanup)
- Diff-based DOM updates for participant cards (avoid re-render flicker)
- `beforeunload` handler for cleanup
- URL params `?room=X` for room sharing + auto-rejoin from localStorage
- Firebase field `drinkers` kept for backward compat; TS code uses `speakers`/`pickSpeakers`

## Important Notes
- **DO NOT deploy without user confirmation** — prod has active users
- Test in empty rooms (Cold, ColdJiab) to avoid disturbing active sessions
- `handleLeave(skipMessage)` — pass `true` when deleting room to skip system message
- `initChat()` calls `destroyChat()` first to prevent listener stacking
- APP_VERSION change clears localStorage room (forces fresh session)
