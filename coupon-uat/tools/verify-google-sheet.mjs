/* verify รอบสุดท้าย — อ่าน gviz CSV (pipeline สด ไม่โดน cache แบบ ODS export) เทียบ engine ทุกคอลัมน์
 * วิธีใช้: curl ข้อมูลสดก่อน (⚠️ export?format=ods โดน cache ให้ค่าเก่า — ใช้ gviz เท่านั้น):
 *   curl -sL "https://docs.google.com/spreadsheets/d/1-4aiKgkZTj1R8Y_FHJhg2QB4si-h4ex1am0gW8IpzNE/gviz/tq?tqx=out:csv&sheet=coupon%20automate" -o C:/tmp/gviz_check.csv
 * แล้วรัน: node verify-google-sheet.mjs
 * หมายเหตุ: "-" = accounting format แสดง 0 · ช่องว่างของแถว error เทียบเฉพาะ AM/AS (badge) ตามพฤติกรรมสูตร Excel */
import fs from "node:fs";
import { calculateCoupon, validateCoupon } from "../../src/couponCalc.ts";

const TOL = 0.005;
const near = (a, b) => Math.abs(a - b) <= TOL;
/* "-": accounting format แสดง 0 เป็นขีด · "": ผลสูตรว่าง (เทียบกับ engine ที่เป็น 0 ได้) */
const num = (s) => (s === "-" ? 0 : s === "" || s == null ? null : Number(String(s).replace(/,/g, "")));

const lines = fs.readFileSync("C:/tmp/gviz_check.csv", "utf8").split("\n").filter((l) => l.trim() !== "");
const parse = (line) => {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === "," && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
};

let checked = 0, pass = 0;
const fails = [];
for (const l of lines) {
  const c = parse(l);
  if (!/^E2E-\d+$/.test(c[0] ?? "")) continue;
  checked++;
  const input = {
    discountType: c[3] || null, subsidize: c[4] || null, people: num(c[5]) === 2 ? 2 : 1, vatBasis: c[6] || null,
    discountTotal: num(c[7]), insurerDiscount: num(c[8]), minPurchase: num(c[9]), maxDiscount: num(c[10]),
    persons: [
      { premium: num(c[13]), vat: num(c[14]), duty: num(c[15]) },
      { premium: num(c[22]), vat: num(c[23]), duty: num(c[24]) },
    ],
  };
  const res = calculateCoupon(input);
  const val = validateCoupon(input);
  const g = (i) => num(c[i]);
  const checks = [
    ["L", g(11), res.discountAfter], ["M", g(12), res.insurerAfter],
    ["Q", g(16), res.persons[0].full], ["R", g(17), res.persons[0].base], ["S", g(18), res.persons[0].tqm],
    ["T", g(19), res.persons[0].insurer], ["U", g(20), res.persons[0].discount], ["V", g(21), res.persons[0].net],
    ["Z", g(25), res.persons[1].full], ["AA", g(26), res.persons[1].base], ["AB", g(27), res.persons[1].tqm],
    ["AC", g(28), res.persons[1].insurer], ["AD", g(29), res.persons[1].discount], ["AE", g(30), res.persons[1].net],
    ["AF", g(31), res.sumPremium], ["AG", g(32), res.sumVat], ["AH", g(33), res.sumDuty], ["AI", g(34), res.sumAll],
    ["AJ", g(35), res.sumTqm], ["AK", g(36), res.sumInsurer], ["AL", g(37), res.sumDiscount],
    ...(val.status === "OK" ? [["AN", g(39), res.tqmReceiveTotal], ["AO", g(40), res.tqmReceive[0]], ["AP", g(41), res.tqmReceive[1]], ["AQ", g(42), res.customerNetTotal]] : []),
  ];
  const bad = [];
  const okVal = (gv, ev) => (gv == null ? ev === 0 : typeof gv === "number" && near(gv, ev));
  for (const [label, gv, ev] of checks) if (!okVal(gv, ev)) bad.push(`${label}: google=${gv} engine=${ev}`);
  if (c[38] !== val.status) bad.push(`AM: google='${c[38]}' engine='${val.status}'`);
  const expectAs = val.status === "" ? "" : val.status === "OK" ? "ผ่าน" : val.display;
  if (c[44] !== expectAs) bad.push(`AS: google='${c[44]}' engine='${expectAs}'`);
  if (bad.length === 0) pass++;
  else fails.push(`${c[0]}: ${bad.join(" | ")}`);
}
console.log(`ผลลัพธ์: ผ่าน ${pass}/${checked} เคส`);
if (fails.length) { console.log("ตก:"); for (const f of fails) console.log("  " + f); }
