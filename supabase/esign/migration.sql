-- esign: documents people sign electronically on pulseskin.co/sign.
-- Tables live in `private` (no API access). The `esign` Edge Function reaches them through service_esign_* functions
-- (service role only). The founder's private admin page in Claude reaches them through esign_admin.* functions run with
-- her own Supabase connection. Signer links are random 48-hex tokens; only their SHA-256 is stored.

create table if not exists private.esign_envelopes (
  id            uuid primary key default gen_random_uuid(),
  title         text not null check (length(title) between 1 and 200),
  body_md       text not null check (length(body_md) between 1 and 200000),
  body_sha256   text not null,
  status        text not null default 'out_for_signature' check (status in ('out_for_signature','completed','void')),
  created_at    timestamptz not null default now(),
  completed_at  timestamptz,
  voided_at     timestamptz,
  pdf           bytea,            -- latest signed PDF (all signatures so far); final once status = completed
  pdf_sha256    text,
  drive_file_id text,             -- set once the completed PDF is filed in Google Drive
  filed_at      timestamptz
);

create table if not exists private.esign_signers (
  id            uuid primary key default gen_random_uuid(),
  envelope_id   uuid not null references private.esign_envelopes(id) on delete cascade,
  position      int  not null default 1,
  name          text not null check (length(name) between 1 and 120),
  email         text check (email is null or length(email) <= 200),
  role_label    text check (role_label is null or length(role_label) <= 120),
  token_hash    text not null unique,
  created_at    timestamptz not null default now(),
  viewed_at     timestamptz,
  signed_at     timestamptz,
  typed_name    text,
  signature_png text,             -- base64 PNG of the drawn signature
  esign_consent_at timestamptz,
  agreed_sha256 text,             -- document hash the signer was shown and agreed to
  ip            text,
  user_agent    text
);
create index if not exists esign_signers_envelope on private.esign_signers(envelope_id);

alter table private.esign_envelopes enable row level security;
alter table private.esign_signers  enable row level security;
revoke all on private.esign_envelopes, private.esign_signers from anon, authenticated;

-- ---------- signer side (Edge Function, service role) ----------

create or replace function public.service_esign_load(tok_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s private.esign_signers; e private.esign_envelopes;
begin
  select * into s from private.esign_signers where token_hash = tok_hash;
  if not found then return jsonb_build_object('ok', false, 'error', 'unknown_link'); end if;
  select * into e from private.esign_envelopes where id = s.envelope_id;
  if e.status = 'void' then return jsonb_build_object('ok', false, 'error', 'void'); end if;
  if s.viewed_at is null then update private.esign_signers set viewed_at = now() where id = s.id; end if;
  return jsonb_build_object('ok', true, 'title', e.title, 'body_md', e.body_md, 'body_sha256', e.body_sha256,
    'signer_name', s.name, 'role_label', s.role_label, 'signed_at', s.signed_at, 'envelope_status', e.status,
    'signers', (select jsonb_agg(jsonb_build_object('name', x.name, 'role_label', x.role_label, 'signed', x.signed_at is not null) order by x.position)
                from private.esign_signers x where x.envelope_id = e.id));
end $$;

create or replace function public.service_esign_sign(tok_hash text, p_typed_name text, p_signature_png text,
  p_agreed_sha256 text, p_ip text, p_user_agent text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s private.esign_signers; e private.esign_envelopes;
begin
  select * into s from private.esign_signers where token_hash = tok_hash for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'unknown_link'); end if;
  select * into e from private.esign_envelopes where id = s.envelope_id for update;
  if e.status = 'void' then return jsonb_build_object('ok', false, 'error', 'void'); end if;
  if s.signed_at is not null then return jsonb_build_object('ok', false, 'error', 'already_signed'); end if;
  if p_agreed_sha256 is distinct from e.body_sha256 then return jsonb_build_object('ok', false, 'error', 'document_changed'); end if;
  if coalesce(length(trim(p_typed_name)), 0) < 2 or coalesce(length(p_signature_png), 0) < 100 or length(p_signature_png) > 400000 then
    return jsonb_build_object('ok', false, 'error', 'bad_signature');
  end if;
  update private.esign_signers set signed_at = now(), esign_consent_at = now(), typed_name = left(trim(p_typed_name), 120),
    signature_png = p_signature_png, agreed_sha256 = p_agreed_sha256, ip = left(p_ip, 80), user_agent = left(p_user_agent, 400)
  where id = s.id;
  if not exists (select 1 from private.esign_signers where envelope_id = e.id and signed_at is null) then
    update private.esign_envelopes set status = 'completed', completed_at = now() where id = e.id;
  end if;
  return jsonb_build_object('ok', true, 'envelope_id', e.id);
end $$;

-- Everything the PDF needs, for one envelope.
create or replace function public.service_esign_envelope(p_envelope uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object('id', e.id, 'title', e.title, 'body_md', e.body_md, 'body_sha256', e.body_sha256,
    'status', e.status, 'created_at', e.created_at, 'completed_at', e.completed_at,
    'signers', (select jsonb_agg(jsonb_build_object('name', s.name, 'email', s.email, 'role_label', s.role_label,
       'viewed_at', s.viewed_at, 'signed_at', s.signed_at, 'typed_name', s.typed_name, 'signature_png', s.signature_png,
       'esign_consent_at', s.esign_consent_at, 'ip', s.ip, 'user_agent', s.user_agent, 'id', s.id) order by s.position)
       from private.esign_signers s where s.envelope_id = e.id))
  from private.esign_envelopes e where e.id = p_envelope;
$$;

create or replace function public.service_esign_store_pdf(p_envelope uuid, p_pdf_b64 text, p_sha256 text)
returns void language sql security definer set search_path = '' as $$
  update private.esign_envelopes set pdf = decode(p_pdf_b64, 'base64'), pdf_sha256 = p_sha256 where id = p_envelope;
$$;

create or replace function public.service_esign_pdf(tok_hash text)
returns jsonb language sql security definer set search_path = '' as $$
  select jsonb_build_object('ok', e.pdf is not null, 'title', e.title, 'status', e.status, 'pdf_b64', encode(e.pdf, 'base64'))
  from private.esign_signers s join private.esign_envelopes e on e.id = s.envelope_id
  where s.token_hash = tok_hash and s.signed_at is not null;
$$;

revoke all on function public.service_esign_load(text), public.service_esign_sign(text,text,text,text,text,text),
  public.service_esign_envelope(uuid), public.service_esign_store_pdf(uuid,text,text), public.service_esign_pdf(text)
  from public, anon, authenticated;
grant execute on function public.service_esign_load(text), public.service_esign_sign(text,text,text,text,text,text),
  public.service_esign_envelope(uuid), public.service_esign_store_pdf(uuid,text,text), public.service_esign_pdf(text)
  to service_role;

-- ---------- founder side (her Supabase connection from the private admin page; never exposed to the API) ----------
create schema if not exists esign_admin;
revoke all on schema esign_admin from public, anon, authenticated;

-- Create an envelope with its signers. Returns each signer's one-time token (shown once; only its hash is kept).
create or replace function esign_admin.create_envelope(p_title text, p_body_md text, p_signers jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare eid uuid; s jsonb; i int := 0; tok text; out jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_signers) <> 'array' or jsonb_array_length(p_signers) = 0 or jsonb_array_length(p_signers) > 10 then
    raise exception 'signers must be a list of 1 to 10';
  end if;
  insert into private.esign_envelopes(title, body_md, body_sha256)
  values (trim(p_title), p_body_md, encode(extensions.digest(convert_to(p_body_md, 'UTF8'), 'sha256'), 'hex'))
  returning id into eid;
  for s in select * from jsonb_array_elements(p_signers) loop
    i := i + 1;
    tok := encode(extensions.gen_random_bytes(24), 'hex');
    insert into private.esign_signers(envelope_id, position, name, email, role_label, token_hash)
    values (eid, i, trim(s->>'name'), nullif(trim(lower(s->>'email')), ''), nullif(trim(s->>'role_label'), ''),
            encode(extensions.digest(convert_to(tok, 'UTF8'), 'sha256'), 'hex'));
    out := out || jsonb_build_object('name', trim(s->>'name'), 'token', tok);
  end loop;
  return jsonb_build_object('envelope_id', eid, 'signers', out);
end $$;

-- Replace one signer's link (the old one stops working).
create or replace function esign_admin.new_link(p_signer uuid)
returns text language plpgsql set search_path = '' as $$
declare tok text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  update private.esign_signers set token_hash = encode(extensions.digest(convert_to(tok, 'UTF8'), 'sha256'), 'hex')
  where id = p_signer and signed_at is null;
  if not found then raise exception 'signer not found or already signed'; end if;
  return tok;
end $$;

create or replace function esign_admin.list()
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'title', e.title, 'status', e.status, 'created_at', e.created_at,
    'completed_at', e.completed_at, 'has_pdf', e.pdf is not null, 'pdf_sha256', e.pdf_sha256, 'drive_file_id', e.drive_file_id,
    'filed_at', e.filed_at,
    'signers', (select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'email', s.email, 'role_label', s.role_label,
        'viewed_at', s.viewed_at, 'signed_at', s.signed_at) order by s.position) from private.esign_signers s where s.envelope_id = e.id)
    ) order by e.created_at desc), '[]'::jsonb)
  from private.esign_envelopes e;
$$;

create or replace function esign_admin.pdf_b64(p_envelope uuid)
returns text language sql set search_path = '' as $$
  select encode(pdf, 'base64') from private.esign_envelopes where id = p_envelope and status = 'completed';
$$;

create or replace function esign_admin.mark_filed(p_envelope uuid, p_drive_file_id text)
returns void language sql set search_path = '' as $$
  update private.esign_envelopes set drive_file_id = p_drive_file_id, filed_at = now() where id = p_envelope;
$$;

create or replace function esign_admin.void(p_envelope uuid)
returns void language sql set search_path = '' as $$
  update private.esign_envelopes set status = 'void', voided_at = now() where id = p_envelope and status <> 'completed';
$$;

revoke all on all functions in schema esign_admin from public, anon, authenticated, service_role;
