# Member Permission Management — Implementation Document

> เอกสารประกอบระบบสิทธิ์ — ROUND 1 + ROUND 2 เสร็จสมบูรณ์ (อัปเดต 2026-11-28)
> Branch: `feature/member-permission-management`

## 1. Original Requirements (สรุป)

เปลี่ยนระบบสิทธิ์จาก "role ตายตัว + deputy hardcode" เป็น RBAC ที่ super admin จัดการผ่านหน้าเว็บได้โดยไม่ต้อง deploy:

- **Actual Role** (po/dev/qa/ux — เลือกตอน join) แยกออกจาก **Access Role** (permission template) เด็ดขาด
- Access Role: Global + Per-Room · Override ราย action: Global + Per-Room · สถานะ Inherit/Allow/Deny
- สิทธิ์ผูก **Member ID** (push key ของ `members/`) ไม่ใช่ชื่อ — เปลี่ยนชื่้อสิทธิ์ไม่หาย / ลบแล้วเพิ่มชื่อเดิมไม่สืบทอด
- Vote/Custom Vote ใช้ **actual role template เป็นฐานเสมอ** (Dev ใช้ access PO ก็ยังโหวตในฐานะ Dev)
- เก็บนอก `rooms/` — รอด delete room / clear all / scheduled cleanup
- ไม่เพิ่ม login (anonymous auth เดิม) · Access Role = PO ≠ Super Admin
- ยังไม่แตะ runtime behavior ในรอบ 1 (engine สร้างเสร็จ ยังไม่เชื่อม action)

## 2. Architecture ที่ใช้จริง

```
src/permissions/
  types.ts     — type ทั้งหมด (PermissionKey 38 ตัว, MemberPermissionProfile, ...)
  registry.ts  — PERMISSION_REGISTRY = single source of truth ของทุก action
                 + audited defaults ต่อ role (ถอดจากพฤติกรรมเดิมในโค้ด)
  resolver.ts  — pure resolver (resolvePermission/resolveAccessRole/resolveAll)
  store.ts     — Firebase adapter (listener singleton, save ผ่าน runTransaction
                 + updatedAt guard, audit append, sanitize ค่าจาก DB)
  session.ts   — session ผู้ใช้ปัจจุบัน (init/destroy ตาม join/leave, can(),
                 onPermissionsChanged, legacy deputy cutover)
  adminUi.ts   — Member Permission Modal + Role Templates matrix + Audit pane (โครง)
```

Module dependencies (ไม่มี cycle):
```
types.ts ← registry ← resolver ← session/adminUi
                                  ↑          ↑
                                 store ←─────┘ (store ← registry เท่านั้น)
room.ts → session (init/destroy)   admin.ts → adminUi → store/resolver
voting/clickup/ui/... (ROUND 2 จะ import session.can)
```

## 3. Permission Resolution Order (resolver.ts)

1. Per-Room Action Override (`rooms/{roomId}/overrides/{key}`)
2. Global Action Override (`global/{key}`)
3. Per-Room Access Role Template (`rooms/{roomId}/accessRole` — `"actual"` = ใช้ actual role โดยเฉพาะ, ไม่มี = สืบทอด global)
4. Global Access Role Template (`accessRole` — ไม่มี = actual role)
5. Actual Role Template (role ที่ join — `"admin"` วัดเป็น po ตาม isPO เดิม)
6. Audited Registry Default (base ของ template — DB เก็บเฉพาะค่าที่แก้ทับ)

- Template = `admin/rolePermissions/{role}/{key}` (DB) **?? audited default** — default คือ base ของ template ทุก role
- `source` รายงาน "ระดับที่เลือก template" (actual_role/global_access_role/room_access_role) · `registry_default` เหลือเฉพาะ fail-closed (unknown key/role)
- **Vote keys** (`voting_vote`, `voting_custom_vote`) — `actualRoleOnly: true` → ข้ามขั้น 3-4 เสมอ (individual override จำกัด/ให้ได้ แต่ access role ไม่แตะสิทธิ์โหวต)

Fail-closed:
- unknown key → deny · override ค่าไม่ใช่ boolean → ถูกเพิกเฉย (= inherit)
- accessRole invalid → ถือว่าไม่มีค่า · actual role ไม่รู้จัก → deny ทุก action
- อ่าน override ใช้ undefined check ไม่ใช่ `||` (explicit false ไม่หาย)

## 4. Action Inventory (38 keys — audit จากโค้ดจริง 2026-11-28)

| Category | Key | เดิม gate ที่ | Default po/dev/qa/ux |
|---|---|---|---|
| poker | voting_vote | ไม่มี (ทุกคนโหวต) | ✓/✓/✓/✓ (actualRoleOnly) |
| poker | voting_custom_vote | ไม่มี | ✓/✓/✓/✓ (actualRoleOnly) |
| poker | voting_reveal | voting.ts handleReveal → isRoomAdmin | po เท่านั้น |
| poker | voting_reset | voting.ts handleReset → isRoomAdmin | po |
| poker | voting_unlock | voting.ts addRevoteButton → isRoomAdmin | po |
| clickup | clickup_fetch_task | clickup.ts handleResolveClickUp | po |
| clickup | clickup_clear_task | clickup.ts handleClearClickUpTask | po |
| clickup | clickup_save_points | clickup.ts handleSaveToClickUp | po |
| clickup | clickup_regroom_task | clickup.ts handleReuseHistoryTask | po |
| clickup | clickup_view_history | clickup.ts openTaskHistory (ทุกคน) | ทุก role |
| clickup | clickup_clear_history | history modal clear btn | po |
| grooming | grooming_change_mode | clickup.ts handleSetGroomMode | po |
| grooming | grooming_no_need_task | clickup.ts setNoNeedTask | po |
| grooming | grooming_no_need_test | clickup.ts handleNoNeedTestToggle | po |
| grooming | gating_no_need_dev | handleNoNeedDevToggle | po |
| grooming | grooming_no_need_ux | handleNoNeedUxToggle | po |
| grooming | grooming_hot_fix | handleHotFixToggle | po |
| room | room_kick_member | voting.ts handleKick | po |
| room | room_delete | room.ts handleDeleteRoom + btn | po |
| settings | settings_auto_unlock | ui.ts saveSettings | po |
| settings | settings_toggle_poker..clickup (7 ตัว) | ui.ts saveSettings (ซ้อนด้วย featurePermissions ของ super admin) | po ทั้งหมด |
| chat | chat_read | chat.ts toggleChat (ทุกคน) | ทุก role |
| chat | chat_send | chat.ts sendChatMessage | ทุก role |
| chat | reaction_message | reactions.ts toggleMessageReaction | ทุก role |
| chat | reaction_live | reactions.ts sendLiveReaction | ทุก role |
| sound | sound_send | sounds.ts triggerSound/sendSound | ทุก role |
| wheel | wheel_spin/shuffle/add_entry/reset/clear | wheel.ts (ไม่มี gate) | ทุก role |
| speaker | speaker_clear_counts | voting.ts handleClearSpeakerCounts | po |

**ไม่สร้าง key (แยกพร้อมเหตุผล — อยู่ใน registry.ts header comment):**
- `room_create` — ห้องสร้างอัตโนมัติตอน join (room.ts doJoinRoom) = automatic internal op
- `speaker_pick` — internal step ของ reveal (ผู้มีสิทธิ์ reveal ได้ internal ops ครบ)
- `settings_custom_cards` + auto-unlock lock — สิทธิ์ super admin (ระบบแยก ผ่าน admin room)
- dark/light mode, local mute, shortcut config, leave room ตัวเอง — local preference

## 5. Firebase Data Structure

```
admin/
  rolePermissions/
    {po|dev|qa|ux}/{permissionKey} = boolean   # sparse — เก็บเฉพาะค่าที่ต่างจาก default
    _updatedAt / _updatedBy                     # concurrency guard (reader กรอง key _* ออก)
  memberPermissions/
    {memberId}/
      accessRole: "po"|"dev"|"qa"|"ux"|"actual"   # ไม่มี = ตาม actual role
      global/{permissionKey} = boolean            # explicit override เท่านั้น
      rooms/{roomId}/accessRole                   # "actual" = actual โดยเฉพาะ / ไม่มี = สืบทอด global
      rooms/{roomId}/overrides/{permissionKey} = boolean
      updatedAt / updatedBy / schemaVersion (=1)
  permissionAuditLogs/{pushId}/                   # ROUND 2 UI (store เขียนแล้ว)
  permissionMigrations/deputy/completedAt         # cutover flag (legacy deputy)
members/{pushId}/  # มีอยู่เดิม — id นี้คือ reference ของสิทธิ์
rooms/{roomId}/users/{uid}/memberId               # เพิ่ม field (additive) — join เขียนมา
```

## 6. Files Added / Modified (ROUND 1)

**Added:**
- `src/permissions/types.ts` — type definitions ทั้งหมด
- `src/permissions/registry.ts` — registry + audited defaults + normalizeTemplateRole
- `src/permissions/resolver.ts` — pure resolver
- `src/permissions/store.ts` — Firebase adapter + transaction save + audit
- `src/permissions/session.ts` — session context + can() + legacy cutover
- `src/permissions/adminUi.ts` — modal + templates matrix + audit pane โครง
- `src/__tests__/permissionResolver.test.ts` (36 tests)
- `src/__tests__/permissionSession.test.ts` (18 tests)
- `src/__tests__/permissionAdminUi.dom.test.ts` (16 tests)
- `docs/member-permission-implementation.md` (ไฟล์นี้)

**Modified:**
- `src/types.ts` — User.memberId + CurrentUser.memberId
- `src/members.ts` — getMemberById + getMemberIdByName
- `src/app.ts` — refreshRealNameOptions ใช้ memberId เป็น option value
- `src/room.ts` — join เข็ียน memberId ลง user record + localStorage · init/destroy permission session · leave เก็บ memberId
- `src/auth.ts` — auto-rejoin restore memberId
- `src/constants.ts` — ROOM_OPTIONS (room config กลาง)
- `src/admin.ts` — sub-tabs (Members/Templates/Audit) + ปุ่มโล่ + badges + search/filter + ลบสมาชิก→ลบ profile
- `src/index.html` — member-sub-tabs + toolbar + panes
- `src/style.css` — CSS ระบบสิทธิ์ (ใช้ CSS vars ของ theme เดิม, responsive, mobile)
- `src/firebase.ts` — export runTransaction

## 7. Existing Behavior Preserved

- **Audited defaults = พฤติกรรมเดิมทุกอย่าง** — สมาชิกที่ไม่มี profile + template ที่ไม่ถูกแก้ ทำงานเหมือนก่อนมีระบบนี้ (PO/deputy/สมาชิกทั่วไป)
- Legacy deputy (Cing) ยังได้สิทธิ์ครบผ่าน cutover path จนกว่าจะมี profile / ปิด legacy
- dropdown "ชื่อ ClickUp" แสดงชื่อเหมือนเดิม (value ภายในเป็น memberId) + backward-compat หน้าเก่าที่ value เป็นชื่อ
- `users/{uid}.memberId` เป็น field เพิ่ม — โค้ดเก่าไม่อ่านจึงไม่กระทบ
- การจัดกลุ่มโหวต/คะแนน/Consensus/Last voter/Speaker/ClickUp comment ใช้ actual role จาก room record เหมือนเดิมทุกจุด

## 8. Tests Executed (ROUND 2 สุดท้าย)

| ชุด | คำสั่ง | ผล |
|---|---|---|
| TypeScript | `npx tsc --noEmit` | ✅ ผ่าน |
| Unit+Integration+DOM | `npx vitest run` (pnpm test) | ✅ 227/227 (baseline 146 + ใหม่ 81) |
| Build | `pnpm build` | ✅ ผ่าน (chunk-size warning เดิม) |
| Backend | `cd backend && npm test` | ✅ 23/23 (เดิม 13 + permission 10) |
| Playwright E2E (perms) | `E2E_BASE_URL=http://localhost:5174 pnpm test:e2e:perms` | ✅ **ALL PASS — 18 assertions / 12 scenarios** (เจ้าของอนุมัติรัน localhost เมื่อ 2026-11-28 · ใช้ห้อง ColdJiab+Cold · self-cleaning ครบ — ตรวจ DB หลังรันสะอาด) |

## 9. Bugs Found & Fixed

1. **TDZ ใน modal** (R1): subscribe callback emit sync ก่อน DOM สร้างเสร็จ → ย้าย subscription ไปหลังสร้าง DOM
2. **Race initial-load ทับ draft** (R1): initial load มาช้าเขียนทับ draft ที่ผู้ใช้เพิ่งแก้ → แก้ด้วย profileLoadGen + dirty guard (พบจาก integration test จริง)
3. happy-dom ไม่มี global `Option` (R1) → createElement helper
4. **app.js TDZ** (R2): mount auth middleware ก่อน `const app = express()` → backend พังหมด → ย้ายหลัง app สร้าง (จับได้จาก backend test)
5. **fixture รั่วข้ามเคสใน backend test** (R2): rtdbResponses ไม่ถูก reset ระหว่างเคส → เคลียร์ใน startServers
6. **firebase mock ไม่มี `auth` export** (R2): api() ใหม่เรียก getIdToken ทำ noNeedCheckboxes test พัง → เพิ่ม auth ใน mock
7. **Enter แก้ชื่อสมาชิกแล้วแถวไม่ re-render** (พบจาก E2E — bug เดิมของหน้า Member): RTDB local echo ยิง listener ทันทีที่ `update()` ถูกเรียก ขณะ input ยัง focus → โดน guard "กัน re-render ทำล้าย input" แล้วแถวชื่อเก่าค้างจนกว่าจะมี event อื่น → แก้: Enter = `input.blur()` ให้ blur handler เป็นคน save (path เดียวกับ click-away ที่ถูกอยู่แล้ว) — `admin.ts`
8. **serverTimestamp sentinel ใน committed snapshot** (พบจาก E2E): `runTransaction` commit แล้ว snapshot ให้ `_updatedAt` เป็น sentinel ไม่ใช่ number → expectedUpdatedAt กลายเป็น null → save รอบถัดไปบน modal/pane เดิมชน guard กลายเป็น conflict ลม ๆ → แก้: หลัง commit re-fetch updatedAt จริงจาก server (`store.ts` ทั้ง saveMemberProfile + saveRoleTemplates)

## 10. ROUND 2 สิ่งที่ทำเพิ่ม (สรุปการเชื่อม)

- **ห้องแบบกำหนดเอง (เพิ่มภายหลัง 2026-11-28 v2)**: `src/customRooms.ts` + tab "🏢 ห้อง" ใน super admin panel — เพิ่ม/ลบห้องผ่านหน้าเว็บได้ทันที (เก็บ `settings/customRooms/{code}` รอดการล้างห้อง) · โผล่ใน dropdown หน้าแรก (real-time ผ่าน listener + localStorage cache) + tab ตั้ง feature ของ admin + Room Selector ของสิทธิ์ · flag `requireMember` = บังคับเลือกชื่อสมาชิกเหมือนห้อง poker (ใช้ระบบสิทธิ์เต็มรูปแบบ) — validation รหัส (อักษร/ตัวเลข/_/- ยาว 2-20, ห้ามชนเดิม/reserved) · E2E S30 ครอบ end-to-end

- **Action wiring ครบทุก key 38 ตัว** — ทุก handler + UI render เรียก `can(key)` (ดูตาราง §12 ว่าจุดไหนใช้ key ไหน) · การโหวตเพิ่ม permission check ใน `voteBlocked` + disable การ์ดแยก fixed/custom
- **Real-time**: `room.ts` ต่อ `onPermissionsChanged` → `rerenderFromLastRoomData()` + `applyFeatureFlags()` + `syncChatInputState()` — grant/revoke กลางห้องเห็นทันที (มี test ยืนยัน)
- **Settings granular**: ปุ่ม Save โชว์เมื่อมีสิทธิ์ settings อย่างน้อย 1 อย่าง · toggle แต่ละ feature disable ตาม settings_toggle_* (ซ้อนกับ super-admin lock เดิม) · saveSettings เขียนเฉพาะ feature ที่มีสิทธิ์
- **Backend**: `backend/permission.js` — verify Firebase ID token (RS256, Google certs, ไม่เพิ่ม dependency) + room membership อ่าน RTDB REST ด้วย token ของ user เอง · env `CLICKUP_REQUIRE_AUTH=1` เปิดใช้ (default ปิด — พฤติกรรมเดิม + log เตือน) · client ส่ง `auth` block ไปกับทุก ClickUp request แล้ว
- **Migration**: `src/permissions/migration.ts` + modal (ปุ่ม "🔄 Deputy Migration" ใน tab Member) — Dry Run / Migrate (idempotent + transaction + audit) / Complete Cutover (confirm 2 ชั้น) / Rollback
- **Audit Logs UI เต็มรูปแบบ**: latest first + filter (ชื่อ/action/scope) + load more (+50)
- **E2E spec**: `e2e/permissions.e2e.mjs` — ครอบ S01-S05, S07-S12, S15, S16, S24, S25, S27 + self-cleanup (สถานะ Not Run รออนุมัติ)

## 11. Known Issues / Limitations (สุดท้าย)

- **Trust model**: anonymous auth = session uid ไม่ใช่ตัวบุคคล · member identity = self-selected (เลือกชื่อ+id คนอื่นได้ = ได้สิทธิ์คนนั้น) — ระบบนี้ไม่ใช่ verified identity system
- **Permission enforcement เป็น client-side** เป็นหลัก — Firebase RTDB ยังไม่มี rules (repo ไม่มี database.rules — ตรวจไม่ได้)
- **Backend**: ตรวจได้ถึงระดับ "token ถูกต้อง + เป็นสมาชิกของห้อง" เท่านั้น (ยังไม่ resolve per-key ฝั่ง server) — ต้องใช้ firebase-admin + rules ในอนาคต (เตรียมทางไว้ที่ `req.permissionSession`)
- **chat_read deny = UI restriction** เท่านั้น (ข้อมูลยังส่งถึงเครื่องผ่าน listener ที่ต่ออยู่ — ไม่ใช่ confidentiality)
- Audit log เขียนจาก client (integrity ขึ้นกับ client) — แจ้ง error ถ้าเขียนไม่ได้
- E2E รันผ่านบน dev server localhost (เขียน Firebase จริงของโปรเจกต์ในห้องทดสอบ ColdJiab/Cold + ล้างตัวเองครบ — ตรวจ DB หลังรันแล้ว) · หมายเหตุ: เครื่องนี้ port 5173 อาจถูกโปรเจกต์อื่นยึด — รัน dev ที่ 5174 แล้วส่ง `E2E_BASE_URL`
- `clickup_view_history` ยังเปิดให้ทุกคนเข้าเงื่อนไข open modal ได้ (deny จะกันตรง handler/ปุ่ม reuse)

## 12. Round 2 Integration Points (ระดับฟังก์ชัน)

| Action | ไฟล์:ฟังก์ชัน | เปลี่ยนเป็น |
|---|---|---|
| Reveal | voting.ts `handleReveal` + updateUI (btnReveal display) | can("voting_reveal") |
| Reset | voting.ts `handleReset` + updateUI | can("voting_reset") |
| Unlock | voting.ts `addRevoteButton` + click handler | can("voting_unlock") |
| Kick | voting.ts `handleKick` + buildKickButton/diff | can("room_kick_member") |
| Clear speakers | voting.ts `handleClearSpeakerCounts` | can("speaker_clear_counts") |
| Save ClickUp | voting.ts `renderSaveButton` + clickup.ts `handleSaveToClickUp` | can("clickup_save_points") |
| Fetch/Clear task | clickup.ts `handleResolveClickUp`/`handleClearClickUpTask` + renderTaskBanner (input row) | can("clickup_fetch_task")/("clickup_clear_task") |
| Re-groom | clickup.ts `handleReuseHistoryTask` + history row button | can("clickup_regroom_task") |
| History view/clear | clickup.ts `openTaskHistory` / clear btn | can("clickup_view_history")/("clickup_clear_history") |
| Groom mode | clickup.ts `handleSetGroomMode` + groomModeControls | can("grooming_change_mode") |
| No Need ×4 + Hot Fix | clickup.ts setNoNeedTask/toggleNoNeedRole/handleHotFixToggle + syncTaskCheckbox + noNeedToggles | can("grooming_no_need_*")/("grooming_hot_fix") |
| Delete room | room.ts `handleDeleteRoom` + ui.ts applyFeatureFlags + updateUI | can("room_delete") |
| Settings save | ui.ts `openSettings`/`saveSettings` (auto-unlock + 7 feature toggles) | can("settings_auto_unlock")/("settings_toggle_*") |
| Task reminder | clickup.ts `updateTaskRequiredReminder` | can("clickup_fetch_task") (ผู้ที่ดึง task ได้เท่านั้นต้องเตือน) |
| Vote | voting.ts `handleVote`/`handleCustomVote` + voteBlocked | can("voting_vote")/("voting_custom_vote") |
| Chat | chat.ts `toggleChat`/`sendChatMessage` + btn visibility | can("chat_read")/("chat_send") |
| Reactions | reactions.ts `sendLiveReaction`/`toggleMessageReaction` | can("reaction_live")/("reaction_message") |
| Sound | sounds.ts `triggerSound`/`sendSound` + picker | can("sound_send") |
| Wheel | wheel.ts handle* + btn visibility | can("wheel_*") |

**Real-time hook**: room.ts joinRoom → `onPermissionsChanged(re-render)` (ใช้ lastRoomData ของ voting.ts — export เพิ่ม `rerenderWithLastRoomData()`)

## 13. Security Limitations (ยืนยันตาม requirement)

- Anonymous auth = ยืนยัน **session uid** ไม่ใช่ตัวบุคคล · member identity = self-selected (เลือกชื่อคนอื่นได้ = ได้สิทธิ์คนนั้น)
- ระบบนี้ **ไม่ใช่ verified identity system** — ห้ามกล่าวอ้างป้องกัน impersonation ได้สมบูรณ์
- Permission enforcement ทั้งหมดเป็น client-side (Firebase RTDB ไม่มี rules แยกตาม role — ตรวจไม่ได้เพราะ repo ไม่มี database.rules ใน firebase.json)
- `chat_read` deny = **UI restriction** เท่านั้น (Firebase ยังอนุญาตอ่านตรง) — ไม่ใช่ data confidentiality
- Identity binding ในอนาคต: engine รับ memberId จาก session ตัวเดียว — เพิ่ม verification ที่ joinRoom ได้โดยไม่ต้อง rewrite
- Super admin (name+role+admin room, client-side) เป็นระบบแยก — Access Role = PO ไม่มีทางแตะ super admin panel (ไม่มี key นั้นใน registry)
