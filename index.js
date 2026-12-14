global.regeneratorRuntime = require('regenerator-runtime');

const fs = require('fs');
const path = require('path');
const { PDFDocument, degrees, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

// ====================== SETTINGS (yaha badlo) ======================
const CONFIG = {
  inputDir: path.join(__dirname, 'input'),
  outputDir: path.join(__dirname, 'output'),
  fontPath: path.join(__dirname, 'fonts', 'Kalam-Regular.ttf'),
  signaturePath: path.join(__dirname, 'signature.png'), // optional

  // Naam ka look
  nameFontSize: 15,
  nameColor: [0.05, 0.1, 0.45],        // dark blue ink (r,g,b 0-1). Black chahiye to [0,0,0]
  nameOffsetX: 8,                      // "Name :" ke baad kitna gap
  nameBaselineAdjust: -2,              // upar/niche adjust (negative = niche)

  // Consent form: 'उपभोक्ता के हस्ताक्षर:' line ke aage signature
  signGapX: 50,                        // label/printed naam ke end se kitna aage
  signBaselineAdjust: -3,              // upar/niche (negative = niche)
  signFontSize: 24,                    // signature (handwriting naam) ka size

  // Signature
  signatureWidth: 110,                 // signature.png ki width (points)
  signatureGapBelowName: 8,            // naam aur signature ke beech gap
  signatureFallbackFontSize: 26,       // signature.png na ho to naam is size me likhega

  // Human jaisa variation
  jitter: true,
  maxTiltDeg: 1.6,                     // naam thoda tedha
  sizeVariation: 0.06,                 // +-6% size

  // Hindi transliteration (Google Input Tools). false = English hi likhega
  useHindiTransliteration: true,
  retries: 3,
};
// ===================================================================

let pdfjsLib;
async function loadPdfjs() {
  if (!pdfjsLib) pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  return pdfjsLib;
}

const rand = (min, max) => Math.random() * (max - min) + min;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- PDF se text items nikaalo ----------
async function extractItems(pdfBytes) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  }).promise;

  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const items = content.items
      .filter((i) => i.str && i.str.trim() !== '')
      .map((i) => ({
        str: i.str,
        x: i.transform[4],
        y: i.transform[5],
        w: i.width,
        h: i.height || Math.abs(i.transform[3]),
      }));
    pages.push({ pageIndex: p - 1, items });
  }
  await doc.destroy();
  return pages;
}

// items ko lines me group karo (same y)
function groupLines(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of sorted) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < 3);
    if (line) line.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  lines.forEach((l) => {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
  });
  return lines.sort((a, b) => b.y - a.y);
}

// ---------- Customer ka naam nikaalo ----------
function findCustomerName(pages) {
  for (const pg of pages) {
    const lines = groupLines(pg.items);

    // 1) "उपभोक्ता का नाम : XYZ" wali line
    for (const l of lines) {
      if (/उपभोक्ता|उपभोक्ता|उपभोक्त/.test(l.text) || /उपभ/.test(l.text)) {
        const m = l.text.match(/[:：]\s*([A-Za-z][A-Za-z .'-]+)\s*$/);
        if (m) return clean(m[1]);
      }
    }

    // 2) Fallback: address line ("VILL"/"पता") se theek upar wali line ka English part
    const addrIdx = lines.findIndex((l) => /VILL|BLOCK|पता/.test(l.text));
    if (addrIdx > 0) {
      const m = lines[addrIdx - 1].text.match(/[:：]\s*([A-Za-z][A-Za-z .'-]+)\s*$/);
      if (m) return clean(m[1]);
    }
  }
  return null;
}
const clean = (s) => s.replace(/\s+/g, ' ').trim();

// ---------- "Name :" label ki position ----------
function findNameLabel(pages) {
  let best = null;
  for (const pg of pages) {
    const lines = groupLines(pg.items);
    for (const l of lines) {
      const idx = l.items.findIndex((i) => /^\s*Name\s*:?\s*$/i.test(i.str));
      if (idx === -1) continue;
      // label + uske saath ka ":" item (agar alag hai)
      let endX = l.items[idx].x + l.items[idx].w;
      for (let k = idx + 1; k < l.items.length; k++) {
        if (/^\s*:\s*$/.test(l.items[k].str)) endX = Math.max(endX, l.items[k].x + l.items[k].w);
        else break;
      }
      const cand = { pageIndex: pg.pageIndex, x: endX, y: l.items[idx].y, h: l.items[idx].h };
      // Agar kai "Name" mile to sabse niche wala (jo form ka hissa hai) lo
      if (!best || cand.pageIndex > best.pageIndex || (cand.pageIndex === best.pageIndex && cand.y < best.y)) best = cand;
    }
  }
  return best;
}


function findSignLabel(pages) {
  let best = null;
  for (const pg of pages) {
    const lines = groupLines(pg.items);
    for (const l of lines) {
      if (!/हस्ता|हस्त|हस्ताक्षर/.test(l.text)) continue;
      const last = l.items[l.items.length - 1];
      const endX = Math.max(...l.items.map((i) => i.x + i.w));
      const startX = l.items[0].x;
      const cand = { pageIndex: pg.pageIndex, x: endX, startX, y: l.y, h: last.h };
      if (!best || cand.pageIndex > best.pageIndex || (cand.pageIndex === best.pageIndex && cand.y < best.y)) best = cand;
    }
  }
  return best;
}

// ---------- English -> Hindi ----------
const translitCache = new Map();
async function toHindi(name) {
  if (!CONFIG.useHindiTransliteration) return name;
  const key = name.toLowerCase();
  if (translitCache.has(key)) return translitCache.get(key);

  const words = key.split(' ');
  const out = [];
  for (const w of words) {
    let hi = null;
    for (let t = 1; t <= CONFIG.retries && !hi; t++) {
      try {
        const url = `https://inputtools.google.com/request?text=${encodeURIComponent(w)}&itc=hi-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8&app=demopage`;
        const res = await fetch(url);
        const data = await res.json();
        if (data[0] === 'SUCCESS') hi = data[1][0][1][0];
      } catch (e) {
        await sleep(500 * t);
      }
    }
    if (!hi) return null; // fail -> caller English use karega
    out.push(hi);
  }
  const result = out.join(' ');
  translitCache.set(key, result);
  return result;
}

// ---------- Main per-PDF kaam ----------
async function processPdf(file, ctx) {
  const inPath = path.join(CONFIG.inputDir, file);
  const bytes = fs.readFileSync(inPath);

  const pages = await extractItems(bytes);
  const totalText = pages.reduce((n, p) => n + p.items.length, 0);
  if (totalText === 0) throw new Error('PDF me text nahi mila (scanned/image PDF - OCR chahiye)');

  const nameEn = findCustomerName(pages);
  if (!nameEn) throw new Error('उपभोक्ता का नाम wali line nahi mili');

  // Pehle "हस्ताक्षर" line dhoondho, nahi mili to "Name :" label
  const signLabel = findSignLabel(pages);
  const nameLabel = signLabel ? null : findNameLabel(pages);
  if (!signLabel && !nameLabel) throw new Error('न "हस्ताक्षर" line mili, न "Name :" label');
  const mode = signLabel ? 'SIGN' : 'NAME';

  let nameText = await toHindi(nameEn);
  let usedEnglish = false;
  if (!nameText) {
    nameText = nameEn;
    usedEnglish = true;
  }

  const pdf = await PDFDocument.load(bytes);
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(ctx.fontBytes, { subset: false }); // subset:true se Hindi matras tootte hain
  const sigImage = ctx.sigBytes
    ? (ctx.sigType === 'jpg' ? await pdf.embedJpg(ctx.sigBytes) : await pdf.embedPng(ctx.sigBytes))
    : null;
  const [r, g, b] = CONFIG.nameColor;
  const jit = CONFIG.jitter;

  if (mode === 'SIGN') {
    // ---- Consent form: "उपभोक्ता के हस्ताक्षर:" ke aage signature ----
    const page = pdf.getPage(signLabel.pageIndex);
    const pageW = page.getWidth();
    const x = signLabel.x + CONFIG.signGapX + (jit ? rand(-4, 8) : 0);
    const y = signLabel.y + CONFIG.signBaselineAdjust + (jit ? rand(-2, 2) : 0);
    const tilt = jit ? rand(1, 5) : 3;

    if (sigImage) {
      const w = CONFIG.signatureWidth * (jit ? 1 + rand(-0.05, 0.05) : 1);
      const h = sigImage.height * (w / sigImage.width);
      page.drawImage(sigImage, { x, y: y - h * 0.25, width: w, height: h, rotate: degrees(jit ? rand(-3, 3) : 0), opacity: 0.95 });
    } else {
      let size = CONFIG.signFontSize * (jit ? 1 + rand(-CONFIG.sizeVariation, CONFIG.sizeVariation) : 1);
      // page se bahar na jaye
      const maxW = pageW - x - 25;
      const wNow = font.widthOfTextAtSize(nameText, size);
      if (wNow > maxW) size = size * (maxW / wNow);
      page.drawText(nameText, { x, y, size, font, color: rgb(r, g, b), rotate: degrees(tilt) });
    }
  } else {
    // ---- "Name :" wala page: naam + niche signature ----
    const label = nameLabel;
    const page = pdf.getPage(label.pageIndex);
    const size = CONFIG.nameFontSize * (jit ? 1 + rand(-CONFIG.sizeVariation, CONFIG.sizeVariation) : 1);
    const tilt = jit ? rand(-CONFIG.maxTiltDeg, CONFIG.maxTiltDeg) : 0;
    const x = label.x + CONFIG.nameOffsetX + (jit ? rand(-2, 3) : 0);
    const y = label.y + CONFIG.nameBaselineAdjust + (jit ? rand(-1.5, 1.5) : 0);

    page.drawText(nameText, { x, y, size, font, color: rgb(r, g, b), rotate: degrees(tilt) });

    const sigTopY = y - CONFIG.signatureGapBelowName;
    if (sigImage) {
      const scale = (CONFIG.signatureWidth * (jit ? 1 + rand(-0.05, 0.05) : 1)) / sigImage.width;
      page.drawImage(sigImage, {
        x: x + (jit ? rand(-3, 6) : 0),
        y: sigTopY - sigImage.height * scale,
        width: sigImage.width * scale,
        height: sigImage.height * scale,
        rotate: degrees(jit ? rand(-3, 3) : 0),
        opacity: 0.95,
      });
    } else {
      const sSize = CONFIG.signatureFallbackFontSize;
      page.drawText(nameText, { x: x + 4, y: sigTopY - sSize, size: sSize, font, color: rgb(r, g, b), rotate: degrees(jit ? rand(2, 6) : 3) });
    }
  }

  fs.writeFileSync(path.join(CONFIG.outputDir, file), await pdf.save());
  return { nameEn, nameText, usedEnglish };
}

// ---------- Batch runner ----------
(async () => {
  fs.mkdirSync(CONFIG.outputDir, { recursive: true });
  const files = fs.readdirSync(CONFIG.inputDir).filter((f) => f.toLowerCase().endsWith('.pdf'));
  if (!files.length) {
    console.log('input/ folder me koi PDF nahi mili.');
    return;
  }

  const ctx = { fontBytes: fs.readFileSync(CONFIG.fontPath), sigBytes: null, sigType: null };
  if (fs.existsSync(CONFIG.signaturePath)) {
    ctx.sigBytes = fs.readFileSync(CONFIG.signaturePath);
    ctx.sigType = /\.jpe?g$/i.test(CONFIG.signaturePath) ? 'jpg' : 'png';
  }

  const report = [];
  let ok = 0, fail = 0;
  console.log(`${files.length} PDF mili. Shuru...\n`);

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    try {
      const res = await processPdf(f, ctx);
      ok++;
      report.push({ file: f, status: res.usedEnglish ? 'OK (English naam - Hindi convert fail)' : 'OK', nameEn: res.nameEn, nameHi: res.nameText });
      console.log(`[${i + 1}/${files.length}] OK   ${f}  ->  ${res.nameEn}  =>  ${res.nameText}`);
    } catch (e) {
      fail++;
      report.push({ file: f, status: 'FAILED: ' + e.message, nameEn: '', nameHi: '' });
      console.log(`[${i + 1}/${files.length}] FAIL ${f}  (${e.message})`);
    }
  }

  // report.csv
  const csv = ['file,status,name_en,name_hi']
    .concat(report.map((r) => [r.file, r.status, r.nameEn, r.nameHi].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')))
    .join('\n');
  fs.writeFileSync(path.join(CONFIG.outputDir, 'report.csv'), '\uFEFF' + csv);

  console.log(`\nDone. Success: ${ok}, Failed: ${fail}. Report: output/report.csv`);
})();