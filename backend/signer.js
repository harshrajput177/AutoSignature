global.regeneratorRuntime = require('regenerator-runtime');

const fs = require('fs');
const path = require('path');
const { PDFDocument, degrees, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const DEFAULT_CONFIG = {
  fontPath: path.join(__dirname, 'fonts', 'Kalam-Regular.ttf'),
  signaturePath: path.join(__dirname, 'signature.png'),

  // Naam ka look
  nameFontSize: 15,
  nameColor: [0.05, 0.1, 0.45],
  nameOffsetX: 8,
  nameBaselineAdjust: -2,

  // Consent form: 'उपभोक्ता के हस्ताक्षर:' line ke aage signature
  signGapX: 50,
  signBaselineAdjust: -3,
  signFontSize: 24,

  // Signature
  signatureWidth: 110,
  signatureGapBelowName: 8,
  signatureFallbackFontSize: 26,

  // Human jaisa variation
  jitter: true,
  maxTiltDeg: 1.6,
  sizeVariation: 0.06,

  // Hindi transliteration (Google Input Tools)
  useHindiTransliteration: true,
  retries: 3,
};

let pdfjsLib;
async function loadPdfjs() {
  if (!pdfjsLib) pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  return pdfjsLib;
}

const rand = (min, max) => Math.random() * (max - min) + min;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => s.replace(/\s+/g, ' ').trim();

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

function findCustomerName(pages) {
  for (const pg of pages) {
    const lines = groupLines(pg.items);

    for (const l of lines) {
      if (/उपभोक्ता|उपभोक्त/.test(l.text) || /उपभ/.test(l.text)) {
        const m = l.text.match(/[:：]\s*([A-Za-z][A-Za-z .'-]+)\s*$/);
        if (m) return clean(m[1]);
      }
    }

    const addrIdx = lines.findIndex((l) => /VILL|BLOCK|पता/.test(l.text));
    if (addrIdx > 0) {
      const m = lines[addrIdx - 1].text.match(/[:：]\s*([A-Za-z][A-Za-z .'-]+)\s*$/);
      if (m) return clean(m[1]);
    }
  }
  return null;
}

function findNameLabel(pages) {
  let best = null;
  for (const pg of pages) {
    const lines = groupLines(pg.items);
    for (const l of lines) {
      const idx = l.items.findIndex((i) => /^\s*Name\s*:?\s*$/i.test(i.str));
      if (idx === -1) continue;
      let endX = l.items[idx].x + l.items[idx].w;
      for (let k = idx + 1; k < l.items.length; k++) {
        if (/^\s*:\s*$/.test(l.items[k].str)) endX = Math.max(endX, l.items[k].x + l.items[k].w);
        else break;
      }
      const cand = { pageIndex: pg.pageIndex, x: endX, y: l.items[idx].y, h: l.items[idx].h };
      if (!best || cand.pageIndex > best.pageIndex || (cand.pageIndex === best.pageIndex && cand.y < best.y)) best = cand;
    }
  }
  return best;
}

// Ek text line se signature ki position (label ka end X, Y) nikalta hai
function labelFromLine(pageIndex, l) {
  // Trailing underline items ("______") ko label ke end X me count nahi karte
  const nonUnderlineItems = l.items.filter((i) => !/^[\s_—–.\-]+$/.test(i.str));
  let hasUnderline = nonUnderlineItems.length < l.items.length;
  const refItems = nonUnderlineItems.length > 0 ? nonUnderlineItems : l.items;

  const last = refItems[refItems.length - 1];
  let endX = Math.max(...refItems.map((i) => i.x + i.w));
  const inlineUnderline = last.str.match(/^(.*?)([_—–]{3,})\s*$/);
  if (inlineUnderline) {
    hasUnderline = true;
    const ratio = Math.max(0.1, inlineUnderline[1].length / last.str.length);
    endX = last.x + last.w * ratio;
  }
  return { pageIndex, x: endX, startX: refItems[0].x, y: l.y, h: last.h, hasUnderline };
}

const DATE_LABEL_RE = /दिनांक|दिनाक|\bdate\b/i;
const DATE_NUM_RE = /\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{2,4}/;
const MAX_LINE_GAP = 90; // sign line aur date line ke beech max doori (pt)

// Line ":" ya "____" pe khatam hoti ho (yaani label jaisi line)
const isLabelLike = (t) => t.length < 70 && (/[:：]\s*$/.test(t) || /_{3,}/.test(t));

// Sabse neeche wali "दिनांक / Date" line ka index (lines top->bottom sorted hain)
function findDateIdx(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (DATE_LABEL_RE.test(lines[i].text)) return i;
  for (let i = lines.length - 1; i >= 0; i--) if (DATE_NUM_RE.test(lines[i].text)) return i;
  return -1;
}

function findSignLabel(pages) {
  const norm = (s) => s.normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
  const better = (cand, best) =>
    !best || cand.pageIndex > best.pageIndex || (cand.pageIndex === best.pageIndex && cand.y < best.y);

  // PASS 1: Hindi text se dhoondho ("हस्ताक्षर" ya "उपभोक्ता के ...:")
  // Date line aur uske neeche wali lines sign line nahi ho sakti.
  let best = null;
  let bestCtx = null;
  for (const pg of pages) {
    const lines = groupLines(pg.items);
    const dateIdx = findDateIdx(lines);
    lines.forEach((l, i) => {
      if (dateIdx >= 0 && i >= dateIdx) return;
      if (DATE_LABEL_RE.test(l.text)) return;

      const c = norm(l.text);
      const byWord = /हस्ता|हस्त|हस.*क्षर|क्षर/.test(c);
      const byOwner = /उपभोक्ता?के/.test(c) && !/नाम|खाता|संख्या/.test(c) && c.length < 40;
      if (!byWord && !byOwner) return;

      const cand = labelFromLine(pg.pageIndex, l);
      if (better(cand, best)) { best = cand; bestCtx = { lines, idx: i, pageIndex: pg.pageIndex }; }
    });
  }
  if (best) {
    // Safety: agar chuni hui line page ki sabse aakhri line hai aur uske upar bhi label jaisi
    // line hai, to asli signature line upar wali hai (neeche wali date line hogi).
    const { lines, idx, pageIndex } = bestCtx;
    if (idx === lines.length - 1 && idx > 0 && lines[idx - 1].y - lines[idx].y < MAX_LINE_GAP && isLabelLike(lines[idx - 1].text)) {
      return labelFromLine(pageIndex, lines[idx - 1]);
    }
    return best;
  }

  // PASS 2: Hindi text garbled/alag ho to position se dhoondho.
  // Signature line hamesha "दिनांक / Date" line ke THEEK UPAR hoti hai.
  const lastPg = [...pages].reverse().find((p) => p.items.length > 0);
  if (!lastPg) return null;
  const lines = groupLines(lastPg.items);
  if (lines.length < 2) return null;

  const dateIdx = findDateIdx(lines);
  if (dateIdx > 0 && lines[dateIdx - 1].y - lines[dateIdx].y < MAX_LINE_GAP) {
    return labelFromLine(lastPg.pageIndex, lines[dateIdx - 1]);
  }

  // Date line pehchaani nahi gayi: aakhri 2 lines dekho
  const n = lines.length;
  const bottom = lines[n - 1];
  const above = lines[n - 2];
  if (isLabelLike(bottom.text)) {
    if (isLabelLike(above.text) && above.y - bottom.y < MAX_LINE_GAP) return labelFromLine(lastPg.pageIndex, above);
    return labelFromLine(lastPg.pageIndex, bottom);
  }
  return null;
}

const translitCache = new Map();
async function toHindi(name, config) {
  if (!config.useHindiTransliteration) return name;
  const key = name.toLowerCase();
  if (translitCache.has(key)) return translitCache.get(key);

  const words = key.split(' ');
  const out = [];
  for (const w of words) {
    let hi = null;
    for (let t = 1; t <= config.retries && !hi; t++) {
      try {
        const url = `https://inputtools.google.com/request?text=${encodeURIComponent(w)}&itc=hi-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8&app=demopage`;
        const res = await fetch(url);
        const data = await res.json();
        if (data[0] === 'SUCCESS') hi = data[1][0][1][0];
      } catch (e) {
        await sleep(500 * t);
      }
    }
    if (!hi) return null;
    out.push(hi);
  }
  const result = out.join(' ');
  translitCache.set(key, result);
  return result;
}

function createContext(options = {}) {
  const config = { ...DEFAULT_CONFIG, ...options };
  const ctx = {
    config,
    fontBytes: fs.readFileSync(config.fontPath),
    sigBytes: options.sigBytes || null,
    sigType: options.sigType || null,
  };

  if (!ctx.sigBytes && fs.existsSync(config.signaturePath)) {
    ctx.sigBytes = fs.readFileSync(config.signaturePath);
    ctx.sigType = /\.jpe?g$/i.test(config.signaturePath) ? 'jpg' : 'png';
  }
  return ctx;
}

// Error aaye to report.csv me last 3 lines + codepoints dikhane ke liye (debug)
function debugTail(pages) {
  try {
    const lastPg = [...pages].reverse().find((p) => p.items.length > 0);
    return groupLines(lastPg.items)
      .slice(-3)
      .map((l) => `${JSON.stringify(l.text)} [${[...l.text.slice(0, 12)].map((c) => c.codePointAt(0).toString(16)).join(' ')}]`)
      .join(' || ');
  } catch (e) {
    return '';
  }
}

async function signPdfFile(inPath, outPath, ctx) {
  const config = ctx.config;
  const bytes = fs.readFileSync(inPath);

  const pages = await extractItems(bytes);
  const totalText = pages.reduce((n, p) => n + p.items.length, 0);
  if (totalText === 0) throw new Error('PDF me text nahi mila (scanned/image PDF - OCR chahiye)');

  const nameEn = findCustomerName(pages);
  if (!nameEn) throw new Error(`उपभोक्ता का नाम wali line nahi mili | last lines: ${debugTail(pages)}`);

  const signLabel = findSignLabel(pages);
  const nameLabel = signLabel ? null : findNameLabel(pages);
  if (!signLabel && !nameLabel) {
    throw new Error(`न "हस्ताक्षर" line mili, न "Name :" label | last lines: ${debugTail(pages)}`);
  }
  const mode = signLabel ? 'SIGN' : 'NAME';
  if (signLabel) console.log(`[sign] ${path.basename(inPath)} page=${signLabel.pageIndex} y=${signLabel.y.toFixed(1)} x=${signLabel.x.toFixed(1)} underline=${signLabel.hasUnderline}`);

  let nameText = await toHindi(nameEn, config);
  let usedEnglish = false;
  if (!nameText) {
    nameText = nameEn;
    usedEnglish = true;
  }

  const pdf = await PDFDocument.load(bytes);
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(ctx.fontBytes, { subset: false });
  const sigImage = ctx.sigBytes
    ? (ctx.sigType === 'jpg' ? await pdf.embedJpg(ctx.sigBytes) : await pdf.embedPng(ctx.sigBytes))
    : null;
  const [r, g, b] = config.nameColor;
  const jit = config.jitter;

  if (mode === 'SIGN') {
    const page = pdf.getPage(signLabel.pageIndex);
    const pageW = page.getWidth();
    const gapX = signLabel.hasUnderline ? 18 : config.signGapX;
    const baseAdj = signLabel.hasUnderline ? 4 : config.signBaselineAdjust;
    const x = signLabel.x + gapX + (jit ? rand(-4, 8) : 0);
    const y = signLabel.y + baseAdj + (jit ? rand(-2, 2) : 0);
    const tilt = jit ? rand(1, 5) : 3;

    if (sigImage) {
      const w = config.signatureWidth * (jit ? 1 + rand(-0.05, 0.05) : 1);
      const h = sigImage.height * (w / sigImage.width);
      page.drawImage(sigImage, { x, y: y - h * 0.25, width: w, height: h, rotate: degrees(jit ? rand(-3, 3) : 0), opacity: 0.95 });
    } else {
      let size = config.signFontSize * (jit ? 1 + rand(-config.sizeVariation, config.sizeVariation) : 1);
      const maxW = pageW - x - 25;
      const wNow = font.widthOfTextAtSize(nameText, size);
      if (wNow > maxW) size = size * (maxW / wNow);
      page.drawText(nameText, { x, y, size, font, color: rgb(r, g, b), rotate: degrees(tilt) });
    }
  } else {
    const label = nameLabel;
    const page = pdf.getPage(label.pageIndex);
    const size = config.nameFontSize * (jit ? 1 + rand(-config.sizeVariation, config.sizeVariation) : 1);
    const tilt = jit ? rand(-config.maxTiltDeg, config.maxTiltDeg) : 0;
    const x = label.x + config.nameOffsetX + (jit ? rand(-2, 3) : 0);
    const y = label.y + config.nameBaselineAdjust + (jit ? rand(-1.5, 1.5) : 0);

    page.drawText(nameText, { x, y, size, font, color: rgb(r, g, b), rotate: degrees(tilt) });

    const sigTopY = y - config.signatureGapBelowName;
    if (sigImage) {
      const scale = (config.signatureWidth * (jit ? 1 + rand(-0.05, 0.05) : 1)) / sigImage.width;
      page.drawImage(sigImage, {
        x: x + (jit ? rand(-3, 6) : 0),
        y: sigTopY - sigImage.height * scale,
        width: sigImage.width * scale,
        height: sigImage.height * scale,
        rotate: degrees(jit ? rand(-3, 3) : 0),
        opacity: 0.95,
      });
    } else {
      const sSize = config.signatureFallbackFontSize;
      page.drawText(nameText, { x: x + 4, y: sigTopY - sSize, size: sSize, font, color: rgb(r, g, b), rotate: degrees(jit ? rand(2, 6) : 3) });
    }
  }

  fs.writeFileSync(outPath, await pdf.save());
  return { nameEn, nameText, usedEnglish, mode };
}

module.exports = {
  DEFAULT_CONFIG,
  createContext,
  signPdfFile,
  // debug ke liye
  extractItems,
  groupLines,
  findSignLabel,
  findCustomerName,
};