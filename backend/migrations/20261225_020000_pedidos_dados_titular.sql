create table if not exists public.pedido_dados_titular (
    protocolo uuid primary key,
    igreja_id uuid not null references public.igrejas(id) on delete cascade,
    pessoa_id uuid,
    tipo text not null check (tipo in ('ver', 'corrigir', 'apagar')),
    estado text not null default 'recebido'
        check (estado in ('recebido', 'em_analise', 'concluido', 'recusado')),
    registrado_em timestamptz not null default now(),
    atualizado_em timestamptz not null default now(),
    foreign key (igreja_id, pessoa_id) references public.pessoas (igreja_id, id)
        on delete set null (pessoa_id)
);
create unique index if not exists pedido_dados_titular_aberto_uq
    on public.pedido_dados_titular (igreja_id, pessoa_id, tipo)
    where pessoa_id is not null and estado in ('recebido', 'em_analise');
-- A sessão HTTP é autenticada no servidor antes de assumir o papel de aplicação.
create or replace function public.pedido_dados_ator(tenant uuid, pessoa uuid, admin boolean)
returns boolean language sql stable security invoker set search_path = pg_catalog as $$
    select tenant = public.current_igreja_id()
      and tenant = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid
      and session_user not in ('authenticator', 'authenticated', 'anon')
      and exists (
        select 1 from public.app_users a
        where a.igreja_id = tenant and a.status = 'ativo'
          and a.clerk_user_id = nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub'
          and (
            (admin and exists (
              select 1 from public.user_roles r
              where r.igreja_id = tenant and r.user_id = a.id and r.papel = 'admin'
            ))
            or (not admin and a.pessoa_id = pessoa and exists (
              select 1 from public.pessoas p
              where p.igreja_id = tenant and p.id = pessoa and p.arquivada_em is null
            ))
          )
      )
$$;
revoke all on function public.pedido_dados_ator(uuid, uuid, boolean)
    from public, anon, authenticated, service_role;
grant execute on function public.pedido_dados_ator(uuid, uuid, boolean) to authenticated;

alter table public.pedido_dados_titular enable row level security;
alter table public.pedido_dados_titular force row level security;
drop policy if exists tenant_isolation on public.pedido_dados_titular;
drop policy if exists pedido_dados_leitura on public.pedido_dados_titular;
drop policy if exists pedido_dados_abertura on public.pedido_dados_titular;
drop policy if exists pedido_dados_estado on public.pedido_dados_titular;
create policy pedido_dados_leitura on public.pedido_dados_titular for select to authenticated
    using (public.pedido_dados_ator(igreja_id, pessoa_id, false)
        or public.pedido_dados_ator(igreja_id, null, true));
create policy pedido_dados_abertura on public.pedido_dados_titular for insert to authenticated
    with check (estado = 'recebido' and public.pedido_dados_ator(igreja_id, pessoa_id, false));
create policy pedido_dados_estado on public.pedido_dados_titular for update to authenticated
    using (public.pedido_dados_ator(igreja_id, null, true))
    with check (public.pedido_dados_ator(igreja_id, null, true));

create or replace function public.pedido_dados_preservar()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
    if (new.protocolo, new.igreja_id, new.tipo, new.registrado_em)
       is distinct from (old.protocolo, old.igreja_id, old.tipo, old.registrado_em)
       or (new.pessoa_id is distinct from old.pessoa_id and new.pessoa_id is not null) then
        raise exception 'Identidade do protocolo é imutável' using errcode = '23514';
    end if;
    new.atualizado_em := case when new.estado <> old.estado
        then greatest(clock_timestamp(), old.atualizado_em) else old.atualizado_em end;
    return new;
end $$;
revoke all on function public.pedido_dados_preservar()
    from public, anon, authenticated, service_role;
drop trigger if exists pedido_dados_preservar on public.pedido_dados_titular;
create trigger pedido_dados_preservar before update on public.pedido_dados_titular
    for each row execute function public.pedido_dados_preservar();

revoke all on public.pedido_dados_titular from public, anon, authenticated, service_role;
revoke all (protocolo, igreja_id, pessoa_id, tipo, estado, registrado_em, atualizado_em)
    on public.pedido_dados_titular from public, anon, authenticated, service_role;
grant select (protocolo, igreja_id, pessoa_id, tipo, estado, registrado_em, atualizado_em),
    insert (protocolo, igreja_id, pessoa_id, tipo), update (estado, atualizado_em)
    on public.pedido_dados_titular to authenticated;
-- Volta operacional: fechar a capacidade e preservar os protocolos.
