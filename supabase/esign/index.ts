// esign: electronic signatures on pulseskin.co/sign.
// No JWT: each signer is identified by the random token in their private link (only its SHA-256 is stored).
// Envelopes and links are created by the founder from her private admin page (esign_admin.* in SQL), never here.
// When a signer signs, this function records the signature with an audit trail and rebuilds the envelope's PDF.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { admin, json, sha256Hex } from '../_shared/edge.ts';
import { buildPdf, type Envelope } from './pdf.ts';

const ORIGIN_OK = /^(https:\/\/(www\.)?pulseskin\.co|https:\/\/[\w-]+--pulseskin\.netlify\.app|https:\/\/pulseskin\.netlify\.app|http:\/\/localhost(:\d+)?|http:\/\/127\.0\.0\.1(:\d+)?)$/;
const cors = (req: Request): Record<string, string> => {
  const o = req.headers.get('Origin') ?? '';
  return ORIGIN_OK.test(o)
    ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' }
    : {};
};
const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
const fileName = (title: string) => `${title.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, ' ').slice(0, 80) || 'Signed document'} (signed).pdf`;

// Completed copy to every signer with an email, through Resend when it is set up (RESEND_API_KEY, EMAIL_FROM).
async function emailCompleted(env: Envelope, pdfB64: string): Promise<void> {
  const apiKey = Deno.env.get('RESEND_API_KEY');
  if (!apiKey) return;
  const to = env.signers.map((s) => s.email).filter((e): e is string => !!e);
  if (!to.length) return;
  const names = env.signers.map((s) => s.name).join(' and ');
  await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: Deno.env.get('EMAIL_FROM') ?? 'Pulse <hello@pulseskin.co>', to,
      subject: `Signed: ${env.title}`,
      text: `Hi,\n\n"${env.title}" has been signed by ${names}. Your signed copy is attached, with an audit trail on the last page.\n\nPulse · pulseskin.co`,
      attachments: [{ filename: fileName(env.title), content: pdfB64 }],
    }),
  }).catch(() => undefined);
}

Deno.serve(async (req: Request) => {
  const h = cors(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, h);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = str(body.action, 20);
  const t = str(body.t, 64);
  if (!/^[0-9a-f]{48}$/.test(t)) return json(200, { ok: false, error: 'unknown_link' }, h);
  const tok_hash = await sha256Hex(t);
  const db = admin();

  switch (action) {
    case 'load': {
      const { data, error } = await db.rpc('service_esign_load', { tok_hash });
      return json(error ? 500 : 200, error ? { ok: false, error: 'server' } : data, h);
    }
    case 'sign': {
      if (body.consent !== true) return json(200, { ok: false, error: 'consent_required' }, h);
      const png = str(body.signature_png, 400000).replace(/^data:image\/png;base64,/, '');
      if (!/^[A-Za-z0-9+/=]+$/.test(png)) return json(200, { ok: false, error: 'bad_signature' }, h);
      const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || req.headers.get('cf-connecting-ip') || '';
      const { data, error } = await db.rpc('service_esign_sign', {
        tok_hash, p_typed_name: str(body.typed_name, 120), p_signature_png: png, p_agreed_sha256: str(body.agreed_sha256, 64),
        p_ip: ip, p_user_agent: req.headers.get('user-agent') ?? '',
      });
      if (error) return json(500, { ok: false, error: 'server' }, h);
      if (!data?.ok) return json(200, data, h);
      const { data: env } = await db.rpc('service_esign_envelope', { p_envelope: data.envelope_id });
      const pdf = await buildPdf(env as Envelope);
      const pdfB64 = b64(pdf);
      await db.rpc('service_esign_store_pdf', { p_envelope: data.envelope_id, p_pdf_b64: pdfB64, p_sha256: await sha256Bytes(pdf) });
      const complete = (env as Envelope).status === 'completed';
      if (complete) await emailCompleted(env as Envelope, pdfB64);
      return json(200, { ok: true, complete, file_name: fileName((env as Envelope).title), pdf_b64: pdfB64 }, h);
    }
    case 'pdf': {
      const { data, error } = await db.rpc('service_esign_pdf', { tok_hash });
      if (error) return json(500, { ok: false, error: 'server' }, h);
      if (!data?.ok) return json(200, { ok: false, error: 'not_available' }, h);
      return json(200, { ok: true, complete: data.status === 'completed', file_name: fileName(data.title), pdf_b64: data.pdf_b64 }, h);
    }
    default: return json(400, { ok: false, error: 'unknown_action' }, h);
  }
});
