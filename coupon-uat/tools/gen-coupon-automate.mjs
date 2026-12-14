/* สร้างชีต "coupon automate" (v3) — โครงสร้าง/สูตร/สี/การเว้นบรรทัดตามกลุ่ม เหมือนชีต Coupon UAT
 * รัน: node gen-coupon-automate.mjs  (ต้องรันจากไฟล์ xlsx ดั้งเดิมที่ยังไม่มีชีตนี้ — restore จาก backup ก่อนถ้ารันซ้ำ)
 * ผลลัพธ์ 3 ไฟล์:
 *   1) references/UAT คูปองส่วนลด TA(BOTH).xlsx — เพิ่มชีต "coupon automate" (สูตรจริง + cached จาก engine + style id เดียวกับ UAT)
 *   2) references/coupon automate.xlsx — ไฟล์ 1 ชีตสำหรับ import เข้า Google Sheets (สี+สูตร+freeze ครบ)
 *   3) references/coupon automate.csv — เหมือนกันแต่ไม่มีสี (fallback)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { calculateCoupon, validateCoupon } from "../../src/couponCalc.ts";
import { COUPON_TEST_CASES } from "../../src/couponTestdata.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, "..", "references", "UAT คูปองส่วนลด TA(BOTH).xlsx");
const MINI = path.join(__dirname, "..", "references", "coupon automate.xlsx");
const CSV_OUT = path.join(__dirname, "..", "references", "coupon automate.csv");
const BACKUP = path.join(__dirname, "backup", "UAT คูปองส่วนลด TA(BOTH).backup-2026-12-14-orig.xlsx");
const TODAY = "2026-12-14";
const TOL = 0.005;

/* ── 0) sanity: engine ต้อง reproduce expected ของ 25 เคส UAC ── */
const near = (a, b) => Math.abs(a - b) <= TOL;
for (const tc of COUPON_TEST_CASES) {
  const res = calculateCoupon(tc.input);
  const e = tc.expected;
  const bad = [];
  if (!near(res.discountAfter, e.discountAfter)) bad.push("L");
  if (!near(res.insurerAfter, e.insurerAfter)) bad.push("M");
  for (const pi of [0, 1]) {
    const expP = e.persons?.[pi] ?? {};
    for (const k of ["full", "base", "tqm", "insurer", "discount", "net"]) {
      if (expP[k] != null && !near(res.persons[pi][k], expP[k])) bad.push(`p${pi + 1}.${k}`);
    }
  }
  if (validateCoupon(tc.input).status !== "OK") bad.push("status");
  if (bad.length) throw new Error(`engine mismatch TC ${tc.id}: ${bad.join(", ")}`);
}
console.log(`sanity: engine == Excel expected ทั้ง ${COUPON_TEST_CASES.length} เคส ✓`);

/* ── 1) เคส ── */
const p = (premium, vat, duty) => ({ premium, vat, duty });
const p0 = { premium: null, vat: null, duty: null };

const EXTRA = [
  { id: 26, scenario: "ฟอร์มเปิดใหม่/กด 'ล้างข้อมูล' — select คง default (Fix/Insurer/1/Exclude VAT) ตัวเลขว่างทั้งหมด → INCOMPLETE + ขอบแดง + 'ยังไม่กรอก: ส่วนลดรวมทั้งรายการ · เบี้ย คนที่ 1 · VAT คนที่ 1 · Duty คนที่ 1'", input: { discountType: "Fix Amount", subsidize: "Insurer", people: 1, vatBasis: "Exclude VAT", discountTotal: null, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p0, p0] } },
  { id: 27, scenario: "กรอกแค่ส่วนลด เว้นเบี้ย/VAT/Duty คน 1 → INCOMPLETE", input: { discountType: "Fix Amount", subsidize: "Insurer", people: 1, vatBasis: "Exclude VAT", discountTotal: 50, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p0, p0] } },
  { id: 28, scenario: "ส่วนลดรวมติดลบ → CHECK (automation ใส่ค่าลบได้แม้ input มี min=0)", input: { discountType: "Fix Amount", subsidize: "Insurer", people: 1, vatBasis: "Exclude VAT", discountTotal: -10, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 0), p0] } },
  { id: 29, scenario: "เบี้ยติดลบ → CHECK", input: { discountType: "Percentage", subsidize: "TQM", people: 1, vatBasis: "Exclude VAT", discountTotal: 10, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(-100, 0, 0), p0] } },
  { id: 30, scenario: "% เกิน 100 → CHECK", input: { discountType: "Percentage", subsidize: "Insurer", people: 1, vatBasis: "Include VAT", discountTotal: 150, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 0), p0] } },
  { id: 31, scenario: "BOTH แต่ไม่กรอก Insurer ลด → CHECK", input: { discountType: "Percentage", subsidize: "BOTH", people: 1, vatBasis: "Include VAT", discountTotal: 10, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 0), p0] } },
  { id: 32, scenario: "BOTH + % : Insurer ลด (20) เกินส่วนลดรวม (10) → CHECK", input: { discountType: "Percentage", subsidize: "BOTH", people: 1, vatBasis: "Include VAT", discountTotal: 10, insurerDiscount: 20, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 0), p0] } },
  { id: 33, scenario: "BOTH + Fix : Insurer ลด (150) เกิน MIN(H=100, เบี้ย=1000) → CHECK", input: { discountType: "Fix Amount", subsidize: "BOTH", people: 1, vatBasis: "Exclude VAT", discountTotal: 100, insurerDiscount: 150, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 0), p0] } },
  { id: 34, scenario: "Fix Amount ส่วนลด (5000) เกินฐาน (เบี้ย 1000) → ถูกจำกัดเหลือ 1000", input: { discountType: "Fix Amount", subsidize: "TQM", people: 1, vatBasis: "Exclude VAT", discountTotal: 5000, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 30), p0] } },
  { id: 35, scenario: "% Include VAT ลด 100% → ส่วนลด = ยอดเต็ม จ่ายสุทธิ 0 (ขอบเป๊ะ ไม่ error)", input: { discountType: "Percentage", subsidize: "TQM", people: 1, vatBasis: "Include VAT", discountTotal: 100, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 30), p0] } },
  { id: 36, scenario: "Fix + BOTH : I = H (Insurer รับทั้งหมด) → TQM ลด = 0", input: { discountType: "Fix Amount", subsidize: "BOTH", people: 1, vatBasis: "Exclude VAT", discountTotal: 100, insurerDiscount: 100, minPurchase: null, maxDiscount: null, persons: [p(1000, 70, 30), p0] } },
  { id: 37, scenario: "2 คน คน 1 เบี้ย 0 → คน 1 ได้ส่วนลด 0 ทั้งหมดไปคน 2", input: { discountType: "Percentage", subsidize: "Insurer", people: 2, vatBasis: "Exclude VAT", discountTotal: 10, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(0, 0, 0), p(500, 35, 0)] } },
  { id: 38, scenario: "2 คน ฐานรวม 0 → ส่วนลด 0 ไม่พัง (กันหารศูนย์)", input: { discountType: "Fix Amount", subsidize: "TQM", people: 2, vatBasis: "Exclude VAT", discountTotal: 100, insurerDiscount: null, minPurchase: null, maxDiscount: null, persons: [p(0, 0, 0), p(0, 0, 0)] } },
  { id: 39, scenario: "2 คน Include VAT ทศนิยม + แบ่งสัดส่วน BOTH — เคส rounding", input: { discountType: "Percentage", subsidize: "BOTH", people: 2, vatBasis: "Include VAT", discountTotal: 13, insurerDiscount: 4, minPurchase: null, maxDiscount: null, persons: [p(1234.56, 86.42, 10), p(2345.67, 164.2, 30)] } },
  { id: 40, scenario: "Max Discount ตรงเป๊ะกับส่วนลดที่คำนวณได้ (1819.1×10% = 181.91) → ไม่ถูกตัด", input: { discountType: "Percentage", subsidize: "Insurer", people: 1, vatBasis: "Exclude VAT", discountTotal: 10, insurerDiscount: null, minPurchase: null, maxDiscount: 181.91, persons: [p(1819.1, 127.9, 8), p0] } },
  { id: 41, scenario: "Fix + Min Purchase ไม่ผ่าน (ยอดเต็ม 1100 < Min 2000) → ส่วนลด 0", input: { discountType: "Fix Amount", subsidize: "Insurer", people: 1, vatBasis: "Exclude VAT", discountTotal: 50, insurerDiscount: null, minPurchase: 2000, maxDiscount: null, persons: [p(1000, 70, 30), p0] } },
  { id: 42, scenario: "2 คน % Exclude + Min Purchase ไม่ผ่าน (เบี้ยรวม 950 < Min 1000) → ส่วนลด 0", input: { discountType: "Percentage", subsidize: "TQM", people: 2, vatBasis: "Exclude VAT", discountTotal: 5, insurerDiscount: null, minPurchase: 1000, maxDiscount: null, persons: [p(450, 31.5, 0), p(500, 35, 0)] } },
];

const UI_RULES = [
  ["UI-1", "เลือกประเภทส่วนลด = Fix Amount → ฐานคำนวณถูกบังคับ/ล็อก Exclude VAT + Max Discount ถูก disable และล้างค่า", "coupon-vatbasis.disabled = true และ value = 'Exclude VAT' · coupon-max.disabled = true และ value = ''"],
  ["UI-2", "เลือกผู้รับผิดชอบ = Insurer หรือ TQM → ช่อง Insurer ลด disabled + ล้างค่า (กรอกได้เฉพาะ BOTH)", "coupon-insurer.disabled = true และ value = ''"],
  ["UI-3", "เลือกจำนวนคน = 1 → บล็อกคนที่ 2 ถูกซ่อน", "#coupon-person-2 มี class 'coupon-person-hidden'"],
  ["UI-4", "หน่วยช่องส่วนลดสลับตามประเภท", "Fix Amount → #coupon-discount-suffix = 'บาท' และ #coupon-insurer-suffix = 'บาท' · Percentage → '%' ทั้งคู่"],
];

/* กลุ่มเคส — คั่นด้วยแถวว่างเหมือนชีต Coupon UAT */
const mk = (id, campaign, scenario, note, input) => ({ id, campaign, scenario, note, input });
const GROUPS = [
  { label: "Travel 1 คน", rows: COUPON_TEST_CASES.slice(0, 6).map((tc) => mk(`E2E-${String(tc.id).padStart(2, "0")}`, tc.campaign, tc.product, tc.note ?? null, tc.input)) },
  { label: "Travel 2 คน", rows: COUPON_TEST_CASES.slice(6, 12).map((tc) => mk(`E2E-${String(tc.id).padStart(2, "0")}`, tc.campaign, tc.product, tc.note ?? null, tc.input)) },
  { label: "ประกันรายประเภท (Motor/Home/Health/Accident/Pet/Special)", rows: COUPON_TEST_CASES.slice(12, 18).map((tc) => mk(`E2E-${String(tc.id).padStart(2, "0")}`, tc.campaign, tc.product, tc.note ?? null, tc.input)) },
  { label: "Min Purchase / Max Discount", rows: COUPON_TEST_CASES.slice(18).map((tc) => mk(`E2E-${String(tc.id).padStart(2, "0")}`, tc.campaign, tc.product, tc.note ?? null, tc.input)) },
  { label: "Validation ผิดกติกา — ต้องได้ข้อความ error", rows: EXTRA.filter((e) => e.id <= 33).map((e) => mk(`E2E-${String(e.id).padStart(2, "0")}`, null, e.scenario, null, e.input)) },
  { label: "ขอบเขตการจำกัดส่วนลด (cap ที่ฐาน / 100% / สัดส่วน 0 / ฐานรวม 0)", rows: EXTRA.filter((e) => e.id >= 34 && e.id <= 38).map((e) => mk(`E2E-${String(e.id).padStart(2, "0")}`, null, e.scenario, null, e.input)) },
  { label: "Rounding / ขอบเป๊ะ / Min ไม่ผ่าน", rows: EXTRA.filter((e) => e.id >= 39).map((e) => mk(`E2E-${String(e.id).padStart(2, "0")}`, null, e.scenario, null, e.input)) },
  { label: "UI Rules — กติกาล็อก/ซ่อนฟิลด์ (เช็ค DOM ไม่ใช่ตัวเลข)", rows: UI_RULES.map(([id, scenario, assertion]) => mk(id, null, scenario, assertion, null)) },
];

/* ── 2) สูตร Excel — ยกจาก master row 5 ของชีต Coupon UAT (แพตช์ Min Purchase 2026-10-27) ── */
const F = (r) => {
  const B = `R${r}+IF(F${r}=2,AA${r},0)`;
  return {
    L: `IF(F${r}="","",IF(OR(J${r}="",IF(D${r}="Fix Amount",Q${r}+IF(F${r}=2,Z${r},0),${B})>=J${r}),IF(AND(D${r}="Percentage",ISNUMBER(K${r})),MIN(IF(D${r}="Fix Amount",MIN(MAX(0,H${r}),MAX(0,(${B}))),MIN(MAX(0,(${B})*H${r}/100),MAX(0,(${B})))),MAX(0,K${r})),IF(D${r}="Fix Amount",MIN(MAX(0,H${r}),MAX(0,(${B}))),MIN(MAX(0,(${B})*H${r}/100),MAX(0,(${B}))))),0))`,
    M: `IF(F${r}="","",IF(E${r}="Insurer",L${r},IF(E${r}="TQM",0,IFERROR(L${r}*MIN(IF(D${r}="Fix Amount",MIN(MAX(0,I${r}),MAX(0,(${B}))),MIN(MAX(0,(${B})*I${r}/100),MAX(0,(${B})))),(IF(D${r}="Fix Amount",MIN(MAX(0,H${r}),MAX(0,(${B}))),MIN(MAX(0,(${B})*H${r}/100),MAX(0,(${B})))))) / (IF(D${r}="Fix Amount",MIN(MAX(0,H${r}),MAX(0,(${B}))),MIN(MAX(0,(${B})*H${r}/100),MAX(0,(${B}))))),0))))`,
    Q: `IF($F${r}="","",SUM(N${r}:P${r}))`,
    R: `IF($F${r}="","",IF($D${r}="Fix Amount",N${r},IF($G${r}="Include VAT",Q${r},N${r})))`,
    S: `IF($F${r}="","",U${r}-T${r})`,
    T: `IF(F${r}="","",ROUND(M${r}*IFERROR(R${r}/(${B}),0),2))`,
    U: `IF(F${r}="","",ROUND(L${r}*IFERROR(R${r}/(${B}),0),2))`,
    V: `IF($F${r}="","",Q${r}-U${r})`,
    Z: `IF($F${r}=2,SUM(W${r}:Y${r}),0)`,
    AA: `IF($F${r}=2,IF($D${r}="Fix Amount",W${r},IF($G${r}="Include VAT",Z${r},W${r})),0)`,
    AB: `AD${r}-AC${r}`,
    AC: `IF(F${r}=2,M${r}-T${r},0)`,
    AD: `IF(F${r}=2,L${r}-U${r},0)`,
    AE: `Z${r}-AD${r}`,
    AF: `IF(OR(F${r}=1,F${r}=2),N${r}+IF(F${r}=2,W${r},0),"")`,
    AG: `IF(OR(F${r}=1,F${r}=2),O${r}+IF(F${r}=2,X${r},0),"")`,
    AH: `IF(OR(F${r}=1,F${r}=2),P${r}+IF(F${r}=2,Y${r},0),"")`,
    AI: `IF(AF${r}="","",SUM(AF${r}:AH${r}))`,
    AJ: `S${r}+AB${r}`,
    AK: `T${r}+AC${r}`,
    AL: `U${r}+AD${r}`,
    AM: `IF(COUNTA(D${r}:K${r},N${r}:P${r},W${r}:Y${r})=0,"",IF(AR${r}="","OK",IF(ISNUMBER(SEARCH("กรุณากรอกข้อมูลให้ครบ",AR${r})),"INCOMPLETE","CHECK")))`,
    AN: `IF(AM${r}="OK",SUM(AO${r}:AP${r}),"")`,
    AO: `IF(AM${r}="OK",Q${r}-T${r},"")`,
    AP: `IF(AM${r}="OK",IF(F${r}=2,Z${r}-AC${r},""),"")`,
    AQ: `IF($AM${r}="OK",SUM(V${r},IF(F${r}=2,AE${r},0)),"")`,
    AR: `IF(COUNTA(D${r}:K${r},N${r}:P${r},W${r}:Y${r})=0,"",TEXTJOIN("; ",TRUE,IF(OR(E${r}="",D${r}="",F${r}="",G${r}="",H${r}="",N${r}="",O${r}="",P${r}="",IF(F${r}=2,OR(W${r}="",X${r}="",Y${r}=""),FALSE)),"กรุณากรอกข้อมูลให้ครบ",""),IF(NOT(OR(E${r}="Insurer",E${r}="TQM",E${r}="BOTH")),"ผู้รับผิดชอบส่วนลดไม่ถูกต้อง",""),IF(NOT(OR(D${r}="Fix Amount",D${r}="Percentage")),"ประเภทส่วนลดไม่ถูกต้อง",""),IF(NOT(OR(F${r}=1,F${r}=2)),"จำนวนคนต้องเป็น 1 หรือ 2",""),IF(NOT(OR(G${r}="Include VAT",G${r}="Exclude VAT")),"ฐานลดไม่ถูกต้อง",""),IF(AND(D${r}="Fix Amount",G${r}<>"Exclude VAT"),"Fix Amount ต้อง Exclude VAT",""),IF(OR(IFERROR(H${r}<0,TRUE),NOT(ISNUMBER(H${r}))),"ส่วนลดรวมห้ามติดลบและต้องเป็นตัวเลข",""),IF(AND(D${r}="Percentage",IFERROR(H${r}>100,TRUE)),"ส่วนลดรวมต้องไม่เกิน 100 (กรอก 20 หมายถึง 20%)",""),IF(OR(IFERROR(MIN(N${r}:P${r})<0,TRUE),IF(F${r}=2,IFERROR(MIN(W${r}:Y${r})<0,TRUE),FALSE)),"เบี้ย VAT Duty ห้ามติดลบ",""),IF(AND(F${r}=1,COUNTA(W${r}:Y${r})>0),"เลือก 1 คน ต้องลบข้อมูลคนที่ 2",""),IF(AND(E${r}="BOTH",OR(I${r}="",NOT(ISNUMBER(I${r})),IFERROR(I${r}<0,TRUE))),"กรุณากรอก Insurer ลดให้ถูกต้อง",""),IF(AND(E${r}="BOTH",D${r}="Percentage",OR(IFERROR(I${r}>H${r},TRUE),IFERROR(I${r}>100,TRUE))),"Insurer เกินส่วนลดรวม",""),IF(AND(E${r}="BOTH",D${r}="Fix Amount",IFERROR(I${r}>MIN(H${r},N${r}+IF(F${r}=2,W${r},0)),TRUE)),"Insurer เกินส่วนลดที่ใช้ได้จริง",""),IF(AND(D${r}="Percentage",G${r}="Include VAT",OR(U${r}>Q${r},IF(F${r}=2,AD${r}>Z${r},FALSE))),"ส่วนลดเกินยอดเต็ม",""),IF(AND(J${r}<>"",OR(NOT(ISNUMBER(J${r})),IFERROR(J${r}<0,TRUE))),"Min Purchase ต้องเป็นตัวเลขไม่ติดลบ",""),IF(AND(K${r}<>"",OR(NOT(ISNUMBER(K${r})),IFERROR(K${r}<0,TRUE))),"Max Discount ต้องเป็นตัวเลขไม่ติดลบ",""),IF(AND(D${r}="Fix Amount",K${r}<>""),"Fix Amount ไม่ใช้ Max Discount","")))`,
    AS: `IF(AM${r}="","",IF(AM${r}="OK","ผ่าน",IF(AM${r}="INCOMPLETE","ข้อมูลไม่ครบ",IFERROR(LEFT(AR${r},FIND(";",AR${r})-1),AR${r}))))`,
  };
};
const FORMULA_COLS = new Set(["L", "M", "Q", "R", "S", "T", "U", "V", "Z", "AA", "AB", "AC", "AD", "AE", "AF", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "AO", "AP", "AQ", "AR", "AS"]);

/* ── 3) หัวตาราง + style id ต่อคอลัมน์ (ยกจากชีต Coupon UAT row 4 = หัว / row 5 = ข้อมูล) ── */
const HEADERS = [
  "TC (A)", "Campaign (B)", "Scenario / Campaign Detail (C)",
  "ประเภทส่วนลด [coupon-type] (D)", "ผู้รับผิดชอบส่วนลด [coupon-subsidize] (E)", "จำนวนคน [coupon-people] (F)", "ฐานคำนวณส่วนลด [coupon-vatbasis] (G)",
  "ส่วนลดรวมทั้งรายการ [coupon-discount] Fix=บาท,%=เลข (H)", "Insurer ลดทั้งรายการ [coupon-insurer] เฉพาะ BOTH (I)", "Min Purchase [coupon-min] (J)", "Max Discount [coupon-max] เฉพาะ % (K)",
  "ส่วนลดรวมหลัง Min/Max (L)", "Insurer รวมหลังปรับสัดส่วน (M)",
  "คน1 เบี้ย [coupon-p1-premium] (N)", "คน1 VAT [coupon-p1-vat] (O)", "คน1 Duty [coupon-p1-duty] (P)",
  "คน1 ยอดเต็ม (Q)", "คน1 ฐานลด (R)", "คน1 TQM ลด (S)", "คน1 Insurer ลด (T)", "คน1 ลดรวม (U)", "คน1 จ่ายสุทธิ (V)",
  "คน2 เบี้ย [coupon-p2-premium] (W)", "คน2 VAT [coupon-p2-vat] (X)", "คน2 Duty [coupon-p2-duty] (Y)",
  "คน2 ยอดเต็ม (Z)", "คน2 ฐานลด (AA)", "คน2 TQM ลด (AB)", "คน2 Insurer ลด (AC)", "คน2 ลดรวม (AD)", "คน2 จ่ายสุทธิ (AE)",
  "เบี้ยรวม (AF)", "VAT รวม (AG)", "Duty รวม (AH)", "ยอดรวม เบี้ย+VAT+Duty (AI)", "TQM ลดรวม (AJ)", "Insurer ลดรวม (AK)", "ส่วนลดรวมทุกคน (AL)",
  "สถานะ (AM)", "TQM รับชำระจริง รวม (AN)", "TQM รับชำระจริง คน1 (AO)", "TQM รับชำระจริง คน2 (AP)", "ลูกค้าจ่ายสุทธิ รวม (AQ)",
  "ข้อความผิดกติกา (AR)", "สรุปผล = badge ที่เว็บแสดง (AS)",
  "หมายเหตุ E2E / UI assertion (AT)",
];
const COLS = (() => { const L = []; for (let i = 0; i < HEADERS.length; i++) { let s = "", n = i; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); L.push(s); } return L; })();
const IDX = Object.fromEntries(COLS.map((c, i) => [c, i]));

/* style id แถวข้อมูล — ตาม row 5 ของชีต Coupon UAT */
const STYLE_DATA = { A: 39, B: 40, C: 41, D: 42, E: 42, F: 43, G: 44, H: 44, I: 44, J: 45, K: 45, L: 46, M: 46, N: 44, O: 44, P: 44, Q: 47, R: 47, S: 47, T: 47, U: 47, V: 47, W: 44, X: 44, Y: 44, Z: 47, AA: 47, AB: 47, AC: 47, AD: 47, AE: 47, AF: 48, AG: 48, AH: 48, AI: 49, AJ: 47, AK: 47, AL: 47, AM: 50, AN: 50, AO: 51, AP: 51, AQ: 51, AR: 51, AS: 52, AT: 41 };
/* style id แถวหัวตาราง — ตาม row 4 ของชีต Coupon UAT */
const STYLE_HEADER = { A: 25, B: 26, C: 27, D: 28, E: 28, F: 28, G: 28, H: 28, I: 28, J: 29, K: 29, L: 30, M: 30, N: 31, O: 31, P: 31, Q: 27, R: 27, S: 27, T: 27, U: 27, V: 27, W: 31, X: 31, Y: 31, Z: 27, AA: 27, AB: 27, AC: 27, AD: 27, AE: 27, AF: 32, AG: 32, AH: 32, AI: 32, AJ: 33, AK: 33, AL: 33, AM: 34, AN: 35, AO: 36, AP: 36, AQ: 36, AR: 37, AS: 38, AT: 27 };

const numStr = (x) => String(Math.round(x * 1e6) / 1e6);

/* ── 4) values ต่อแถว (input + cached ของสูตรจาก engine) ── */
function buildValues(row) {
  const v = new Array(HEADERS.length).fill(null);
  v[IDX.A] = row.id; v[IDX.B] = row.campaign; v[IDX.C] = row.scenario;
  if (row.note) v[IDX.AT] = row.note;
  if (!row.input) return v; // UI rule: ไม่มี input/สูตร
  const { input: i } = row;
  const res = calculateCoupon(i);
  const val = validateCoupon(i);
  const two = i.people === 2;
  const [a, b] = i.persons;
  v[IDX.D] = i.discountType; v[IDX.E] = i.subsidize; v[IDX.F] = i.people; v[IDX.G] = i.vatBasis;
  v[IDX.H] = i.discountTotal; v[IDX.I] = i.insurerDiscount; v[IDX.J] = i.minPurchase; v[IDX.K] = i.maxDiscount;
  v[IDX.N] = a.premium; v[IDX.O] = a.vat; v[IDX.P] = a.duty;
  v[IDX.W] = two ? b.premium : null; v[IDX.X] = two ? b.vat : null; v[IDX.Y] = two ? b.duty : null;
  const ok = val.status === "OK";
  v[IDX.L] = res.discountAfter; v[IDX.M] = res.insurerAfter;
  v[IDX.Q] = res.persons[0].full; v[IDX.R] = res.persons[0].base; v[IDX.S] = res.persons[0].tqm;
  v[IDX.T] = res.persons[0].insurer; v[IDX.U] = res.persons[0].discount; v[IDX.V] = res.persons[0].net;
  v[IDX.Z] = res.persons[1].full; v[IDX.AA] = res.persons[1].base; v[IDX.AB] = res.persons[1].tqm;
  v[IDX.AC] = res.persons[1].insurer; v[IDX.AD] = res.persons[1].discount; v[IDX.AE] = res.persons[1].net;
  v[IDX.AF] = res.sumPremium; v[IDX.AG] = res.sumVat; v[IDX.AH] = res.sumDuty; v[IDX.AI] = res.sumAll;
  v[IDX.AJ] = res.sumTqm; v[IDX.AK] = res.sumInsurer; v[IDX.AL] = res.sumDiscount;
  v[IDX.AM] = val.status; v[IDX.AN] = ok ? res.tqmReceiveTotal : "";
  v[IDX.AO] = ok ? res.tqmReceive[0] : ""; v[IDX.AP] = ok ? res.tqmReceive[1] : "";
  v[IDX.AQ] = ok ? res.customerNetTotal : "";
  v[IDX.AR] = val.messages.join("; "); v[IDX.AS] = val.status === "" ? "" : ok ? "ผ่าน" : val.display;
  return v;
}

/* ── 5) XML ── */
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const cell = (col, r, v, formula, styleId) => {
  const ref = `${col}${r}`;
  const s = styleId != null ? ` s="${styleId}"` : "";
  if (formula && FORMULA_COLS.has(col)) {
    const fXml = `<f>${esc(formula)}</f>`;
    if (v == null || v === "") return `<c r="${ref}"${s} t="str">${fXml}<v></v></c>`;
    if (typeof v === "number") return `<c r="${ref}"${s}>${fXml}<v>${numStr(v)}</v></c>`;
    return `<c r="${ref}"${s} t="str">${fXml}<v>${esc(v)}</v></c>`;
  }
  // เซลล์ว่างก็ต้องมี style — ไม่งั้นแถบสีขาวเว้นช่องเหมือนชีตไม่ได้แต้มสี (ทำแบบเดียวกับ Coupon UAT ที่เขียน <c s=".."/> เปล่า ๆ)
  if (v == null || v === "") return `<c r="${ref}"${s}/>`;
  if (typeof v === "number") return `<c r="${ref}"${s}><v>${numStr(v)}</v></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
};

const notes = [
  `coupon automate — ข้อมูล E2E เครื่องคำนวณคูปองส่วนลด TA · โครงสร้าง+สูตร+สี เหมือนชีต Coupon UAT 1:1 (จัดทำ ${TODAY})`,
  "แก้ค่า INPUT คอลัมน์ D–K หรือ N–Y ได้เลย — ผลลัพธ์ L,M,Q–V,Z–AE,AF–AL และสถานะ AM–AS คำนวณใหม่อัตโนมัติ · หน้าเว็บที่ automate: https://scrum-poker-5fbac.web.app/?coupon=1 (ไม่ต้อง login)",
  "วิธีใช้: กรอกฟอร์มเว็บตามคอลัมน์ INPUT (ช่องว่าง = เว้นว่างในฟอร์ม อย่าใส่ 0) แล้วเทียบผลกับคอลัมน์ผลลัพธ์ · AS = badge ที่เว็บแสดง (ผ่าน/ข้อมูลไม่ครบ/ข้อความ error) · เทียบตัวเลข tolerance ±0.005 · เว็บแสดงเลข th-TH 2–3 ตำแหน่ง เช่น 1,955.00",
  "กลุ่มเคส (คั่นแถวว่าง): Travel 1 คน · Travel 2 คน · ประกันรายประเภท · Min/Max · Validation ผิดกติกา · ขอบเขตการจำกัดส่วนลด · Rounding/ขอบเป๊ะ · UI Rules — E2E-01–25 ตรงกับชีต Coupon UAT · UI-1–4 เช็ค DOM ตามคอลัมน์ AT",
];
const groupLabelRow = `<row r="5"><c r="A5" t="inlineStr"><is><t>เคส</t></is></c><c r="D5" t="inlineStr"><is><t>INPUT — แก้ได้ (id ฟิลด์เว็บอยู่ใน [ ])</t></is></c><c r="L5" t="inlineStr"><is><t>ผลคำนวณ — สูตรอัตโนมัติ</t></is></c><c r="AM5" t="inlineStr"><is><t>สถานะ/สรุปผล</t></is></c><c r="AT5" t="inlineStr"><is><t>หมายเหตุ</t></is></c></row>`;
const headerRow = `<row r="6">${HEADERS.map((h, i) => cell(COLS[i], 6, h, null, STYLE_HEADER[COLS[i]])).join("")}</row>`;

/* แถวข้อมูล + แถวว่างคั่นกลุ่ม */
const bodyParts = [];
const csvRows = [];
let r = 7;
for (let g = 0; g < GROUPS.length; g++) {
  if (g > 0) {
    bodyParts.push(`<row r="${r}"/>`); // แถวว่างคั่นกลุ่ม
    csvRows.push([]);
    r++;
  }
  for (const row of GROUPS[g].rows) {
    const values = buildValues(row);
    const f = row.input ? F(r) : null;
    bodyParts.push(`<row r="${r}">${COLS.map((c) => cell(c, r, values[IDX[c]], f ? f[c] : null, STYLE_DATA[c])).join("")}</row>`);
    csvRows.push(COLS.map((c) => {
      if (f && FORMULA_COLS.has(c)) return "=" + f[c];
      const v = values[IDX[c]];
      if (v == null) return "";
      return typeof v === "number" ? numStr(v) : String(v);
    }));
    r++;
  }
}
const lastRow = r - 1;

const sheetDataXml = `${notes.map((t, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(t)}</t></is></c></row>`).join("")}${groupLabelRow}${headerRow}${bodyParts.join("")}`;
/* dropdown + validation — ยกชุดเดียวกับชีต Coupon UAT (sqref ยืดถึงแถว 999 ให้เพิ่มแถวได้) */
const dataValidationsXml =
  `<dataValidations>` +
  `<dataValidation type="list" allowBlank="1" sqref="G7:G999"><formula1>&quot;Exclude VAT,Include VAT&quot;</formula1></dataValidation>` +
  `<dataValidation type="list" allowBlank="1" sqref="D7:D999"><formula1>&quot;Fix Amount,Percentage&quot;</formula1></dataValidation>` +
  `<dataValidation type="list" allowBlank="1" sqref="E7:E999"><formula1>&quot;Insurer,TQM,BOTH&quot;</formula1></dataValidation>` +
  `<dataValidation type="list" allowBlank="1" sqref="F7:F999"><formula1>&quot;1,2&quot;</formula1></dataValidation>` +
  `<dataValidation type="decimal" operator="greaterThanOrEqual" allowBlank="1" sqref="J7:K999"><formula1>0.0</formula1></dataValidation>` +
  `</dataValidations>`;
const sheetXml =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
  `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
  `<dimension ref="A1:AT${lastRow}"/>` +
  `<sheetViews><sheetView workbookViewId="0"><pane ySplit="6" topLeftCell="A7" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
  `<sheetData>${sheetDataXml}</sheetData>` +
  dataValidationsXml +
  `</worksheet>`;

/* ── 6) เขียนไฟล์ ── */
function replaceOnce(haystack, needle, replacement, label) {
  const count = haystack.split(needle).length - 1;
  if (count !== 1) throw new Error(`${label}: expected 1 occurrence, found ${count}`);
  return haystack.replace(needle, replacement);
}

(async () => {
  const zip = await JSZip.loadAsync(fs.readFileSync(SRC));
  const wb0 = await zip.file("xl/workbook.xml").async("string");
  if (wb0.includes('name="coupon automate"')) throw new Error('ชีต "coupon automate" มีอยู่แล้ว — restore ไฟล์ดั้งเดิม (copy tools/backup/...backup-2026-12-14-orig.xlsx ทับ references/) ก่อนรัน');

  fs.mkdirSync(path.dirname(BACKUP), { recursive: true });
  if (!fs.existsSync(BACKUP)) fs.copyFileSync(SRC, BACKUP);
  console.log("original backup ->", BACKUP);

  zip.file("xl/worksheets/sheet3.xml", sheetXml);
  let ct = await zip.file("[Content_Types].xml").async("string");
  ct = replaceOnce(ct, `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" PartName="/xl/worksheets/sheet2.xml"/>`,
    `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" PartName="/xl/worksheets/sheet2.xml"/><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" PartName="/xl/worksheets/sheet3.xml"/>`, "content-types");
  zip.file("[Content_Types].xml", ct);
  let rels = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  rels = replaceOnce(rels, `</Relationships>`, `<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>`, "rels");
  zip.file("xl/_rels/workbook.xml.rels", rels);
  let wb = wb0;
  wb = replaceOnce(wb, `<sheet state="visible" name="คู่มือคำนวณส่วนลด" sheetId="2" r:id="rId6"/>`,
    `<sheet state="visible" name="คู่มือคำนวณส่วนลด" sheetId="2" r:id="rId6"/><sheet state="visible" name="coupon automate" sheetId="3" r:id="rId7"/>`, "workbook sheet");
  zip.file("xl/workbook.xml", wb);

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.writeFileSync(SRC, buf);
  console.log("written ->", SRC, `(${buf.length} bytes, ${csvRows.length} data rows + ${GROUPS.length - 1} separators)`);

  /* mini xlsx 1 ชีต (สำหรับ import เข้า Google Sheets — สี+สูตร+freeze ครบ) */
  const stylesXml = await JSZip.loadAsync(buf).then((z) => z.file("xl/styles.xml").async("string"));
  const themeXml = await JSZip.loadAsync(buf).then((z) => z.file("xl/theme/theme1.xml").async("string"));
  const miniZip = new JSZip();
  miniZip.file("[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default ContentType="application/xml" Extension="xml"/><Default ContentType="application/vnd.openxmlformats-package.relationships+xml" Extension="rels"/>` +
    `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" PartName="/xl/workbook.xml"/>` +
    `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" PartName="/xl/worksheets/sheet1.xml"/>` +
    `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" PartName="/xl/styles.xml"/>` +
    `<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.theme+xml" PartName="/xl/theme/theme1.xml"/>` +
    `</Types>`);
  miniZip.file("_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`);
  miniZip.file("xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet state="visible" name="coupon automate" sheetId="1" r:id="rId1"/></sheets>` +
    `<calcPr fullCalcOnLoad="1"/></workbook>`);
  miniZip.file("xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>` +
    `</Relationships>`);
  miniZip.file("xl/styles.xml", stylesXml);
  miniZip.file("xl/theme/theme1.xml", themeXml);
  miniZip.file("xl/worksheets/sheet1.xml", sheetXml);
  const miniBuf = await miniZip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  fs.writeFileSync(MINI, miniBuf);
  console.log("mini xlsx ->", MINI, `(${miniBuf.length} bytes)`);

  /* CSV (fallback — สูตรเป็น "=...", ไม่มีสี) */
  const csvEsc = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const csvLines = [...notes.map(csvEsc), "", HEADERS.map(csvEsc).join(","), ...csvRows.map((row) => row.map(csvEsc).join(","))];
  fs.writeFileSync(CSV_OUT, "﻿" + csvLines.join("\r\n") + "\r\n", "utf8");
  console.log("csv ->", CSV_OUT);
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
