// Builds the signed PDF: the document as agreed, then a signature page, then an audit trail.
import { PDFDocument, StandardFonts, rgb } from 'npm:pdf-lib@1.17.1';

type Signer = {
  id: string; name: string; email: string | null; role_label: string | null; viewed_at: string | null;
  signed_at: string | null; typed_name: string | null; signature_png: string | null; esign_consent_at: string | null;
  ip: string | null; user_agent: string | null;
};
export type Envelope = {
  id: string; title: string; body_md: string; body_sha256: string; status: string;
  created_at: string; completed_at: string | null; signers: Signer[];
};

// Standard PDF fonts only know Latin-1 plus a few typographic marks; anything else becomes '?'.
const EXTRA = new Set('‘’“”–—…•€™'.split(''));
const clean = (s: string) => s.replace(/ /g, ' ').replace(/[^\n\x20-\x7E¡-ÿ]/g, (c) => (EXTRA.has(c) ? c : '?'));

const fmt = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('en-US', { timeZone: 'America/Chicago', dateStyle: 'long', timeStyle: 'long' });
};

export async function buildPdf(env: Envelope): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(clean(env.title));
  doc.setAuthor('Pulse Cosmetic Solutions LLC');
  doc.setCreator('Pulse e-signature (pulseskin.co/sign)');
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ital = await doc.embedFont(StandardFonts.HelveticaOblique);
  const W = 612, H = 792, M = 64, maxW = W - 2 * M;
  const ink = rgb(0.1, 0.1, 0.12), muted = rgb(0.42, 0.42, 0.45);
  let page = doc.addPage([W, H]);
  let y = H - M;
  const footer = () => {
    page.drawText(clean(`${env.title} · Envelope ${env.id}`), { x: M, y: 36, size: 7.5, font: reg, color: muted });
  };
  footer();
  const need = (h: number) => { if (y - h < M) { page = doc.addPage([W, H]); footer(); y = H - M; } };

  // Wraps words that may each be bold; draws one line at a time.
  type Word = { t: string; b: boolean };
  const drawWords = (words: Word[], size: number, indent = 0, lead = 1.45, color = ink) => {
    const space = reg.widthOfTextAtSize(' ', size);
    let line: Word[] = []; let lw = 0;
    const flush = () => {
      need(size * lead);
      let x = M + indent;
      for (const w of line) {
        const f = w.b ? bold : reg;
        page.drawText(w.t, { x, y: y - size, size, font: f, color });
        x += f.widthOfTextAtSize(w.t, size) + space;
      }
      y -= size * lead; line = []; lw = 0;
    };
    for (const w of words) {
      const ww = (w.b ? bold : reg).widthOfTextAtSize(w.t, size);
      if (line.length && lw + space + ww > maxW - indent) flush();
      line.push(w); lw += (line.length > 1 ? space : 0) + ww;
    }
    if (line.length) flush();
  };
  const toWords = (s: string, allBold = false): Word[] => {
    const out: Word[] = [];
    clean(s).split(/(\*\*[^*]+\*\*)/g).forEach((part) => {
      const b = allBold || /^\*\*.+\*\*$/.test(part);
      const txt = b && part.startsWith('**') ? part.slice(2, -2) : part;
      txt.replace(/\*([^*]+)\*/g, '$1').split(/\s+/).filter(Boolean).forEach((t) => out.push({ t, b }));
    });
    return out;
  };

  // ---- the document ----
  const lines = env.body_md.replace(/\r/g, '').split('\n');
  for (const raw of lines) {
    const l = raw.trimEnd();
    if (!l.trim()) { y -= 6; continue; }
    if (/^#\s/.test(l)) { y -= 4; drawWords(toWords(l.slice(2), true), 17, 0, 1.35); y -= 6; continue; }
    if (/^#{2,4}\s/.test(l)) { y -= 6; drawWords(toWords(l.replace(/^#+\s/, ''), true), 12.5, 0, 1.4); continue; }
    const m = l.match(/^(\s*)[-*]\s+(.*)$/);
    if (m) {
      const ind = 14 + Math.min(m[1].length, 8) * 3;
      need(11 * 1.45);
      page.drawText('•', { x: M + ind - 10, y: y - 11, size: 11, font: reg, color: ink });
      drawWords(toWords(m[2]), 11, ind);
      continue;
    }
    const n = l.match(/^(\d+)\.\s+(.*)$/);
    if (n) {
      need(11 * 1.45);
      page.drawText(`${n[1]}.`, { x: M + 2, y: y - 11, size: 11, font: reg, color: ink });
      drawWords(toWords(n[2]), 11, 18);
      continue;
    }
    drawWords(toWords(l), 11);
  }

  // ---- signatures ----
  page = doc.addPage([W, H]); footer(); y = H - M;
  drawWords(toWords('Signatures', true), 15, 0, 1.4); y -= 4;
  drawWords(toWords('Each person below signed electronically and agreed to sign electronically. The audit trail on the next page records how and when.'), 10, 0, 1.45, muted);
  y -= 10;
  for (const s of env.signers) {
    need(150);
    const label = s.role_label ? `${s.name}, ${s.role_label}` : s.name;
    drawWords(toWords(label, true), 11.5);
    if (s.signed_at && s.signature_png) {
      try {
        const img = await doc.embedPng(Uint8Array.from(atob(s.signature_png), (c) => c.charCodeAt(0)));
        const sc = Math.min(220 / img.width, 70 / img.height);
        page.drawImage(img, { x: M, y: y - img.height * sc - 4, width: img.width * sc, height: img.height * sc });
        y -= img.height * sc + 8;
      } catch { y -= 8; }
      page.drawLine({ start: { x: M, y }, end: { x: M + 260, y }, thickness: 0.6, color: muted });
      y -= 14;
      page.drawText(clean(`Signed as "${s.typed_name ?? ''}" on ${fmt(s.signed_at)}`), { x: M, y, size: 9, font: ital, color: muted });
      y -= 26;
    } else {
      y -= 50;
      page.drawLine({ start: { x: M, y }, end: { x: M + 260, y }, thickness: 0.6, color: muted });
      y -= 14;
      page.drawText('Not signed yet', { x: M, y, size: 9, font: ital, color: muted });
      y -= 26;
    }
  }

  // ---- audit trail ----
  page = doc.addPage([W, H]); footer(); y = H - M;
  drawWords(toWords('Audit trail', true), 15, 0, 1.4); y -= 4;
  const row = (k: string, v: string) => {
    drawWords([{ t: clean(k), b: true }, ...toWords(v || '-')], 9.5, 0, 1.45);
  };
  row('Document:', env.title);
  row('Envelope ID:', env.id);
  row('Document SHA-256:', env.body_sha256);
  row('Sent for signature:', fmt(env.created_at));
  row('Status:', env.status === 'completed' ? `Completed ${fmt(env.completed_at)}` : 'Waiting on signatures');
  row('Times:', 'US Central time. Signing service: pulseskin.co/sign, operated by Pulse Cosmetic Solutions LLC.');
  for (const s of env.signers) {
    y -= 10;
    drawWords(toWords(s.name, true), 11);
    row('Email:', s.email ?? '');
    row('Opened link:', fmt(s.viewed_at));
    row('Consented to sign electronically:', fmt(s.esign_consent_at));
    row('Signed:', fmt(s.signed_at));
    row('Typed name:', s.typed_name ?? '');
    row('IP address:', s.ip ?? '');
    row('Device:', s.user_agent ?? '');
    row('Signer ID:', s.id);
  }
  return await doc.save();
}

