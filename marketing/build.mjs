// Renders every flyer to PNG: `npm run build && node marketing/build.mjs`.
// Needs Playwright with Chromium (npx playwright install chromium). Not part of the npm package.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { qrMatrix } from '../dist/index.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const font = (f) => `data:font/woff2;base64,${fs.readFileSync(path.join(here, 'fonts', f)).toString('base64')}`;
const NPM = 'https://www.npmjs.com/package/@ikonra/wacable';

const COPY = {
  en: {
    legal: 'Unofficial. Not affiliated with WhatsApp or Meta.',
    drop: ['The line drops.', 'Your bot comes back.'],
    dropSub: 'A WhatsApp client for Node.js that reconnects, keeps its session, and saves to disk the messages it has not answered yet.',
    try: ['One command.', 'It answers.'],
    trySub: 'Scan the QR, send “ping” from another phone. No code to write, no browser to install.',
    test: ['Test your bot', 'without a phone.'],
    testSub: 'A fake WhatsApp for your tests. No QR, no network: it runs in CI.',
    move: ['From Baileys,', 'without a new QR.'],
    moveSub: 'Copy the session folder. Identity, encryption sessions and group keys load as they are.',
    light: ['15 packages.', 'No Chrome.'],
    lightSub: 'What npm install leaves on your disk',
    chrome: 'plus Chrome', packages: 'packages', measured: 'Measured 22 Dec 2026. Linux, Node 22, no optional packages.',
    social: 'WhatsApp bots for Node.js that reconnect by themselves, and that you can test without a phone.',
    folderFrom: 'auth_info_baileys', folderTo: 'auth / main', open: 'MIT. TypeScript. Node 20+',
    code: ["<b>await</b> ana.ask(<i>'ping'</i>, <i>'pong'</i>);", '', '<u>// the network goes down…</u>', 'wa.disconnect();', "<b>await</b> ana.send(<i>'ping'</i>);", '', '<u>// …and it still answers</u>', "<b>await</b> ana.waitForReply(<i>'pong'</i>);"],
    pass: 'keeps answering after a drop'
  },
  es: {
    legal: 'No oficial. Sin relación con WhatsApp ni Meta.',
    drop: ['Se corta la línea.', 'Tu bot vuelve solo.'],
    dropSub: 'Un cliente de WhatsApp para Node.js que se reconecta, conserva la sesión y guarda en disco los mensajes que le falta responder.',
    try: ['Un comando.', 'Y responde.'],
    trySub: 'Escaneá el QR y mandá “ping” desde otro teléfono. Sin escribir código ni instalar un navegador.',
    test: ['Probá tu bot', 'sin teléfono.'],
    testSub: 'Un WhatsApp falso para tus tests. Sin QR y sin red: corre en CI.',
    move: ['Desde Baileys,', 'sin QR nuevo.'],
    moveSub: 'Copiá la carpeta de sesión. Identidad, sesiones de cifrado y claves de grupo se cargan como están.',
    light: ['15 paquetes.', 'Sin Chrome.'],
    lightSub: 'Lo que npm install deja en tu disco',
    chrome: 'más Chrome', packages: 'paquetes', measured: 'Medido el 22/12/2026. Linux, Node 22, sin paquetes opcionales.',
    social: 'Bots de WhatsApp en Node.js que se reconectan solos y que podés probar sin teléfono.',
    folderFrom: 'auth_info_baileys', folderTo: 'auth / main', open: 'MIT. TypeScript. Node 20+',
    code: ["<b>await</b> ana.ask(<i>'ping'</i>, <i>'pong'</i>);", '', '<u>// se corta la red…</u>', 'wa.disconnect();', "<b>await</b> ana.send(<i>'ping'</i>);", '', '<u>// …y responde igual</u>', "<b>await</b> ana.waitForReply(<i>'pong'</i>);"],
    pass: 'sigue respondiendo después de un corte'
  }
};

// ---- drawing ----------------------------------------------------------

const INK = '#14130f';
const YELLOW = '#ffcf0d';
const BLUE = '#1746d1';

/** The cable: a thick rubber cord with a light edge and a flat shadow. */
const cord = (d, w = 44) => `
  <path d="${d}" transform="translate(10 16)" fill="none" stroke="#e0b000" stroke-width="${w}" stroke-linecap="butt" stroke-linejoin="round"/>
  <path d="${d}" fill="none" stroke="${INK}" stroke-width="${w}" stroke-linejoin="round"/>
  <path d="${d}" transform="translate(0 ${-w * 0.2})" fill="none" stroke="#5a574c" stroke-width="${w * 0.1}" stroke-linejoin="round"/>`;

/** Plug pointing right; (x, y) is where the cord enters. */
const plug = (x, y, s = 1) => `<g transform="translate(${x} ${y}) scale(${s})">
  <g transform="translate(10 18)" fill="#e0b000"><rect x="-6" y="-34" width="76" height="68" rx="12"/><path d="M60-78H150a26 26 0 0 1 26 26V52a26 26 0 0 1-26 26H60Q40 40 40 0T60-78Z"/><rect x="170" y="-49" width="96" height="22" rx="8"/><rect x="170" y="27" width="96" height="22" rx="8"/></g>
  <g fill="#c9ccd1"><rect x="166" y="-49" width="100" height="22" rx="8"/><rect x="166" y="27" width="100" height="22" rx="8"/></g>
  <g fill="#8d9197"><rect x="166" y="-35" width="100" height="8" rx="4"/><rect x="166" y="41" width="100" height="8" rx="4"/></g>
  <path d="M60-78H150a26 26 0 0 1 26 26V52a26 26 0 0 1-26 26H60Q40 40 40 0T60-78Z" fill="${BLUE}"/>
  <path d="M60 78Q46 50 42 22H176V52a26 26 0 0 1-26 26Z" fill="#0f319c"/>
  <path d="M64-64H148a14 14 0 0 1 14 10" fill="none" stroke="#7f9bf0" stroke-width="7" stroke-linecap="round"/>
  <rect x="-6" y="-34" width="70" height="68" rx="12" fill="${INK}"/>
  <g fill="#4a473d"><rect x="10" y="-34" width="7" height="68"/><rect x="28" y="-34" width="7" height="68"/><rect x="46" y="-34" width="7" height="68"/></g>
</g>`;

/** Socket facing left; (x, y) is where its cord leaves, on the right. */
const socket = (x, y, s = 1) => `<g transform="translate(${x} ${y}) scale(${s})">
  <g transform="translate(10 18)" fill="#e0b000"><path d="M-60-88H-160a26 26 0 0 0-26 26V62a26 26 0 0 0 26 26H-60Q-40 44-40 0T-60-88Z"/><rect x="-64" y="-34" width="70" height="68" rx="12"/></g>
  <path d="M-60-88H-160a26 26 0 0 0-26 26V62a26 26 0 0 0 26 26H-60Q-40 44-40 0T-60-88Z" fill="#fffdf5"/>
  <path d="M-60 88Q-46 56-42 26H-186V62a26 26 0 0 0 26 26Z" fill="#d9d4c4"/>
  <g fill="${INK}"><rect x="-186" y="-52" width="34" height="28" rx="5"/><rect x="-186" y="24" width="34" height="28" rx="5"/></g>
  <rect x="-64" y="-34" width="70" height="68" rx="12" fill="${INK}"/>
  <g fill="#4a473d"><rect x="-50" y="-34" width="7" height="68"/><rect x="-32" y="-34" width="7" height="68"/><rect x="-14" y="-34" width="7" height="68"/></g>
</g>`;

const spark = (x, y, s = 1) => `<g transform="translate(${x} ${y}) scale(${s})" stroke="${INK}" stroke-width="13" stroke-linecap="round"><path d="M0-78V-128M-46-66l-26-42M46-66l26-42M0 78v50M-46 66l-26 42M46 66l26 42" fill="none"/></g>`;

const qr = (size) => {
  const m = qrMatrix(NPM);
  const n = m.length;
  let d = '';
  m.forEach((row, y) => row.forEach((dark, x) => { if (dark) d += `M${x + 3} ${y + 3}h1v1h-1z`; }));
  return `<svg class="qr" width="${size}" height="${size}" viewBox="0 0 ${n + 6} ${n + 6}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="${INK}"/></svg>`;
};

const mark = (s) => `<svg width="${s}" height="${s}" viewBox="0 0 100 100"><rect width="100" height="100" rx="24" fill="${INK}"/><path d="M36 14v24M64 14v24" stroke="${YELLOW}" stroke-width="10" stroke-linecap="round"/><path d="M24 36h52v12a26 26 0 0 1-52 0Z" fill="${YELLOW}"/><path d="M50 70v30" stroke="${YELLOW}" stroke-width="12"/></svg>`;

// ---- pages ------------------------------------------------------------

const css = `
@font-face{font-family:Archivo;src:url(${font('archivo.woff2')});font-weight:100 900;font-stretch:62% 125%}
@font-face{font-family:Mono;src:url(${font('martian-mono.woff2')});font-weight:100 800;font-stretch:75% 112.5%}
*{box-sizing:border-box;margin:0}
body{background:${YELLOW};color:${INK};font-family:Archivo;-webkit-font-smoothing:antialiased}
.page{position:relative;overflow:hidden;background:${YELLOW}}
.page>svg.art{position:absolute;inset:0}
h1{font-weight:850;font-stretch:112%;line-height:.98;letter-spacing:-.025em}
h1 span{display:block;white-space:nowrap}
p{font-weight:520;line-height:1.3}
.mono,code,pre{font-family:Mono;font-stretch:87%}
.top{position:absolute;left:72px;right:72px;top:72px}
.foot{position:absolute;left:72px;right:72px;bottom:60px;display:flex;align-items:flex-end;justify-content:space-between;gap:24px}
.brand{display:flex;align-items:center;gap:18px;font-weight:850;font-stretch:112%;font-size:46px;letter-spacing:-.02em;line-height:1}
.legal{font-size:23px;font-weight:560;text-align:right;line-height:1.3}
.panel{position:absolute;background:${INK};color:#fffdf5;border-radius:28px}
.paper{position:absolute;background:#fffdf5;border-radius:28px;box-shadow:14px 18px 0 #e0b000}
pre b{color:${BLUE};font-weight:650}pre i{font-style:normal;color:#a3310a}pre u{text-decoration:none;color:#6d695c}
.ok{color:#ffcf0d}
.bubble{position:absolute;font-weight:700;border-radius:44px;line-height:1}
.qr{display:block;border-radius:16px}`;

const foot = (t, extra = '') => `<div class="foot"><div class="brand">${mark(66)}wacable</div>${extra || `<div class="legal">${t.legal}</div>`}</div>`;
const head = (lines, sub, size = 116) => `<div class="top"><h1 class="fit" style="font-size:${size}px">${lines.map((l) => `<span>${l}</span>`).join('')}</h1>${sub ? `<p style="font-size:38px;margin-top:30px;max-width:900px">${sub}</p>` : ''}</div>`;
const art = (w, h, body) => `<svg class="art" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;

// Feed cards, 1080×1350. The cord leaves each one at y = 1130 and enters the next there.
const EDGE = 1130;
const cards = {
  '1-reconnect': (t) => art(1080, 1350, `
      ${cord(`M-30 ${EDGE}C160 ${EDGE} 40 720 260 720`)}${plug(250, 720)}
      ${spark(602, 720, 0.86)}
      ${cord(`M862 720C1060 720 930 ${EDGE} 1110 ${EDGE}`)}${socket(872, 720)}`)
    + head(t.drop, t.dropSub, 103)
    + `<div class="panel mono" style="left:250px;top:930px;width:600px;padding:32px 38px;font-size:27px;line-height:1.75"><div>closed: transient</div><div>retry in 2 s</div><div class="ok">open</div></div>`
    + foot(t),

  '2-npx': (t) => art(1080, 1350, cord(`M-30 ${EDGE}H1110`))
    + head(t.try, t.trySub, 138)
    + `<div class="panel mono" style="left:72px;right:72px;top:560px;padding:58px 48px;font-size:43px;font-weight:600;white-space:nowrap"><span class="ok">$</span> npx @ikonra/wacable</div>
       <div class="bubble" style="left:72px;top:790px;background:#fffdf5;padding:36px 52px;font-size:62px;border-bottom-left-radius:8px;box-shadow:10px 14px 0 #e0b000">ping</div>
       <div class="bubble" style="right:72px;top:900px;background:${BLUE};color:#fff;padding:36px 52px;font-size:62px;border-bottom-right-radius:8px;box-shadow:10px 14px 0 #e0b000">pong</div>`
    + foot(t),

  '3-test': (t) => art(1080, 1350, cord(`M-30 ${EDGE}H1110`))
    + head(t.test, t.testSub, 127)
    + `<div class="paper" style="left:72px;right:72px;top:480px;height:466px;padding:38px 48px"><pre style="font-size:29px;line-height:1.68">${t.code.map((l) => l || ' ').join('\n')}</pre></div>
       <div class="panel mono" style="left:72px;right:72px;top:984px;padding:26px 40px;font-size:27px;white-space:nowrap"><span class="ok">✔</span> ${t.pass}</div>`
    + foot(t),

  '4-from-baileys': (t) => {
    const folder = (x, y, label, fill, dark, ink) => `<g transform="translate(${x} ${y})"><path transform="translate(12 18)" d="M0 30a26 26 0 0 1 26-26H150l40 44H390a26 26 0 0 1 26 26V290a26 26 0 0 1-26 26H26a26 26 0 0 1-26-26Z" fill="#e0b000"/><path d="M0 30a26 26 0 0 1 26-26H150l40 44H390a26 26 0 0 1 26 26V290a26 26 0 0 1-26 26H26a26 26 0 0 1-26-26Z" fill="${dark}"/><path d="M0 96H416V290a26 26 0 0 1-26 26H26a26 26 0 0 1-26-26Z" fill="${fill}"/><text x="30" y="160" font-family="Mono" font-stretch="87%" font-size="29" font-weight="650" fill="${ink}">${label}</text><text x="30" y="218" font-family="Mono" font-stretch="80%" font-size="24" fill="${ink}">creds.json</text><text x="30" y="260" font-family="Mono" font-stretch="80%" font-size="24" fill="${ink}">session-….json</text></g>`;
    return art(1080, 1350, `
      ${cord(`M-30 ${EDGE}H1110`)}
      <path d="M508 762h28" stroke="${INK}" stroke-width="22"/><path d="M534 722l44 40-44 40Z" fill="${INK}"/>
      ${folder(72, 590, t.folderFrom, '#fffdf5', '#d9d4c4', INK)}${folder(592, 590, t.folderTo, BLUE, '#0f319c', '#fff')}`)
      + head(t.move, t.moveSub, 118)
      + `<div class="panel mono" style="left:72px;right:72px;top:975px;padding:32px 40px;font-size:27px;white-space:nowrap">new LineManager({ authRoot: <span class="ok">'./auth'</span> })</div>`
      + foot(t);
  },

  '5-light': (t) => {
    const rows = [['wacable', 12, 15, ''], ['Baileys 7.3.0', 35, 51, ''], ['whatsapp-web.js 1.34.8', 87, 194, t.chrome]];
    return art(1080, 1350, `${cord(`M-30 ${EDGE}H150`)}${plug(140, EDGE, 0.8)}`)
      + head(t.light, '', 138)
      + `<div style="position:absolute;left:72px;right:72px;top:370px"><p style="font-size:36px;margin-bottom:34px">${t.lightSub}</p>${rows.map(([name, mb, n, extra], i) => `
        <div style="margin-bottom:28px"><div style="display:flex;justify-content:space-between;align-items:baseline;font-size:34px;font-weight:750;margin-bottom:12px"><span>${name}</span><span style="font-weight:560;font-size:30px">${n} ${t.packages}${extra ? `, ${extra}` : ''}</span></div>
        <div style="display:flex;align-items:center;gap:20px"><div style="width:${(mb / 87) * 770}px;height:68px;background:${i ? INK : BLUE};border-radius:10px"></div><span style="font-size:46px;font-weight:850;font-stretch:112%;white-space:nowrap">${mb} MB</span></div></div>`).join('')}
        <p style="font-size:23px;margin-top:6px">${t.measured}</p></div>`
      + `<div style="position:absolute;right:72px;top:984px">${qr(236)}</div>`
      + foot(t, `<div class="legal">${t.legal}</div>`);
  }
};

const story = (t) => art(1080, 1920, `
    ${cord('M-30 1010C160 1010 60 1010 250 1010')}${plug(230, 1010, 1.05)}${spark(604, 1010, 0.9)}
    ${cord('M870 1010H1110')}${socket(888, 1010, 1.05)}`)
  + `<div class="top" style="top:270px"><h1 class="fit" style="font-size:103px">${t.drop.map((l) => `<span>${l}</span>`).join('')}</h1><p style="font-size:42px;margin-top:36px">${t.dropSub}</p></div>
     <div class="panel mono" style="left:72px;right:72px;top:1230px;padding:48px 44px;font-size:43px;font-weight:600;white-space:nowrap"><span class="ok">$</span> npx @ikonra/wacable</div>
     <div style="position:absolute;left:72px;right:72px;bottom:230px;display:flex;justify-content:space-between;align-items:flex-end"><div><div class="brand" style="font-size:56px">${mark(80)}wacable</div><p style="font-size:26px;margin-top:22px;max-width:560px">${t.open}<br>${t.legal}</p></div>${qr(250)}</div>`;

const wide = (t) => art(1280, 640, `
    ${cord('M-30 470H190', 38)}${plug(180, 470, 0.86)}${spark(480, 470, 0.68)}
    ${cord('M690 470H1310', 38)}${socket(712, 470, 0.86)}`)
  + `<div style="position:absolute;left:64px;top:54px;right:64px"><h1 style="font-size:92px">${t.drop.map((l) => `<span>${l}</span>`).join('')}</h1><p style="font-size:29px;margin-top:22px;max-width:1000px">${t.social}</p></div>
     <div class="panel mono" style="right:64px;top:425px;padding:28px 34px;font-size:29px;font-weight:600;white-space:nowrap"><span class="ok">$</span> npx @ikonra/wacable</div>
     <div class="brand" style="position:absolute;right:64px;bottom:34px;font-size:34px;gap:14px">${mark(48)}wacable</div>
     <div class="legal" style="position:absolute;left:64px;bottom:38px;font-size:19px">${t.legal}</div>`;

const jobs = [{ file: 'logo.png', w: 512, h: 512, html: `<div style="background:${INK};width:512px;height:512px">${mark(512)}</div>`, scale: 1 }];
for (const [lang, t] of Object.entries(COPY)) {
  for (const [name, draw] of Object.entries(cards)) jobs.push({ file: `${lang}/${name}.png`, w: 1080, h: 1350, html: draw(t), scale: 1 });
  jobs.push({ file: `${lang}/story.png`, w: 1080, h: 1920, html: story(t), scale: 1 });
  jobs.push({ file: `readme-${lang}.png`, w: 1280, h: 640, html: wide(t), scale: 1 });
}

const browser = await chromium.launch();
await Promise.all(jobs.map(async ({ file, w, h, html, scale }) => {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>${css}</style><div class="page" style="width:${w}px;height:${h}px">${html}</div>`);
  await page.evaluate(() => document.fonts.ready);
  // headlines shrink until their longest line fits between the margins
  await page.evaluate(() => {
    for (const h of document.querySelectorAll('.fit')) {
      const widest = () => Math.max(...[...h.children].map((el) => { const g = document.createRange(); g.selectNodeContents(el); return g.getBoundingClientRect().width; }));
      while (widest() > innerWidth - 144) h.style.fontSize = `${parseFloat(getComputedStyle(h).fontSize) - 1}px`;
    }
  });
  // nothing may stick out of the page or of its panel
  const bad = await page.evaluate(() => [...document.querySelectorAll('h1 span, p, pre, .panel, .paper, .legal, .bubble')].filter((el) => {
    const r = el.getBoundingClientRect();
    const range = document.createRange(); range.selectNodeContents(el);
    const c = range.getBoundingClientRect();
    return c.right > innerWidth - 40 || r.bottom > innerHeight || (/panel|paper/.test(el.className) && (c.right > r.right - 20 || c.bottom > r.bottom + 1));
  }).map((el) => el.textContent.trim().slice(0, 50)));
  if (bad.length) console.warn(`${file}: overflows → ${bad.join(' | ')}`);
  const out = path.join(here, file);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await page.screenshot({ path: out });
  await page.close();
}));
await browser.close();
console.log(`${jobs.length} images in ${path.relative(process.cwd(), here) || '.'}/`);
