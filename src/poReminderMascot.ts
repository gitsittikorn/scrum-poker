/**
 * PO Reminder Mascot — มอนสเตอร์ม่วงน่ารักโผล่จากขอบซ้ายล่าง โบกมือเตือน PO
 * ให้ดึง Task จาก ClickUp ("PO จ๋าาา ดึง Task ให้หน่อยจ้า! 👋")
 *
 * Component แยกของตัวเอง (leaf module — ไม่ import โมดูลอื่น ไม่สร้าง cycle):
 *  - visibility คุมด้วย class .on บน root เพียงตัวเดียว — cycle "แสดง 5 วิ / ซ่อน 5 วิ
 *    วนซ้ำ" ทำด้วย CSS keyframes ล้วน (ไม่มี JS timer ไม่มี setInterval)
 *  - DOM สร้างครั้งเดียวแบบ lazy แล้ว reuse ตลอดเซสชัน (ไม่สร้างซ้ำตอน state เปลี่ยน)
 *  - mount ไว้ใน #room-page = หายอัตโนมัติตอนกลับ landing page
 *  - pointer-events: none ทั้งก้อน + aria-hidden = ไม่บัง/ไม่แตะปุ่มไหน ไม่รบกวน
 *    การโหวต ไม่ขยับ layout (position: fixed) และไม่ทำ screen reader ประกาศซ้ำ
 *    (ข้อมูลเดียวกันมีในแถบเตือน task-required-reminder อยู่แล้ว)
 *  - สีม่วงอิงแบรนด์ ClickUp (#7B68EE) · บับเบิลใช้ CSS variable ตาม theme
 *  - eligibility คำนวณที่ clickup.ts (isTaskRequiredActive — เงื่อนไขเดียวกับแถบเตือน
 *    และโลโก้ pulse+bounce) แล้วส่ง boolean มาที่นี่ — ไฟล์นี้ไม่รู้ logic ของห้อง
 */
const MASCOT_ID = "po-reminder-mascot";

let root: HTMLElement | null = null;

/** ตัวมอนสเตอร์ SVG — เขาคู่ + ตากลมโต + แก้มชมพู + ยิ้ม + แขนขวายกโบก
 *  (แขนเป็น <g class="po-mascot-arm"> แยกเพื่อให้ CSS หมุนที่ไหล่ได้โดยไม่ขยับตัว) */
const MONSTER_SVG = `
<svg class="po-mascot-svg" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
  <ellipse cx="45" cy="106" rx="10" ry="6" fill="#5B4AC9"/>
  <ellipse cx="75" cy="106" rx="10" ry="6" fill="#5B4AC9"/>
  <path d="M40 44 L29 20 L50 34 Z" fill="#7B68EE"/>
  <path d="M80 44 L91 20 L70 34 Z" fill="#7B68EE"/>
  <ellipse cx="60" cy="74" rx="37" ry="34" fill="#7B68EE"/>
  <ellipse cx="60" cy="82" rx="26" ry="18" fill="#8D7CF4" opacity=".45"/>
  <g class="po-mascot-arm">
    <path d="M92 66 Q112 56 117 38" stroke="#7B68EE" stroke-width="11" stroke-linecap="round" fill="none"/>
    <circle cx="117" cy="38" r="8.5" fill="#9D8FF5"/>
  </g>
  <circle cx="48" cy="68" r="9" fill="#fff"/>
  <circle cx="73" cy="68" r="9" fill="#fff"/>
  <circle cx="50" cy="70" r="4.5" fill="#2D2440"/>
  <circle cx="75" cy="70" r="4.5" fill="#2D2440"/>
  <circle cx="52" cy="66.5" r="1.6" fill="#fff"/>
  <circle cx="77" cy="66.5" r="1.6" fill="#fff"/>
  <path d="M51 86 Q61 94 71 86" stroke="#2D2440" stroke-width="4" stroke-linecap="round" fill="none"/>
  <circle cx="37" cy="80" r="5" fill="#FF8FB1" opacity=".55"/>
  <circle cx="84" cy="80" r="5" fill="#FF8FB1" opacity=".55"/>
</svg>`;

/** สร้าง DOM ของ mascot ครั้งเดียว — โครง: wrapper(fixed ซ้ายล่างเหนือ taskbar)
 *  เรียงเป็นคอลัมน์: ป้ายคำพูดอยู่เหนือหัวมอนสเตอร์ (อ่านทันทีไม่ต้องกวาดตาไปขวา) */
function buildMascot(): HTMLElement {
  const wrap = document.createElement("div");
  wrap.id = MASCOT_ID;
  wrap.className = "po-mascot";
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `
    <div class="po-mascot-bubble">PO จ๋าาา<br>ดึง Task ให้หน่อยจ้า! 👋</div>
    <div class="po-mascot-body">${MONSTER_SVG}</div>`;
  (document.getElementById("room-page") ?? document.body).appendChild(wrap);
  return wrap;
}

/** เปิด/ปิด mascot — เรียกได้บ่อยเท่าไหร่ก็ได้ (toggle class เดียว ไม่แตะ DOM ถ้าไม่จำเป็น)
 *  สร้าง DOM เมื่อยังไม่เคยสร้าง หรือ node เก่าถูกถอดออกจาก document ไปแล้ว
 *  (isConnected = false เช่น ถูก cleanup ภายนอก) — สร้างใหม่ตัวเดียวไม่ซ้ำ */
export function setPOReminderMascot(active: boolean): void {
  if (active && (!root || !root.isConnected)) root = buildMascot();
  root?.classList.toggle("on", active);
}
