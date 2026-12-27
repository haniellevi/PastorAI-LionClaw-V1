-- CAP-33/58: pedidos novos, independentes da fila de multiplicação.
create table if not exists public.pedidos_lideranca (
    igreja_id uuid not null references public.igrejas(id) on delete cascade,
    id uuid not null,
    autor_id uuid not null,
    pessoa_id uuid not null,
    celula_id uuid,
    lider_anterior_id uuid,
    nome text,
    bairro text,
    cobertura text,
    criada_em timestamptz not null default now(),
    decidida_em timestamptz,
    decisor_id uuid,
    resultado_id uuid,
    primary key (igreja_id, id),
    check (
        (celula_id is null and nome is not null and bairro is not null and cobertura is not null)
        or (celula_id is not null and nome is null and bairro is null and cobertura is null)
    ),
    check (
        (decidida_em is null and decisor_id is null and resultado_id is null)
        or (decidida_em is not null and decisor_id is not null and resultado_id is not null)
    )
);

alter table public.pedidos_lideranca enable row level security;
alter table public.pedidos_lideranca force row level security;
drop policy if exists tenant_isolation on public.pedidos_lideranca;
create policy tenant_isolation on public.pedidos_lideranca for all to authenticated
    using (igreja_id = public.current_igreja_id()
        and igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid
        and session_user not in ('authenticator','authenticated','anon'))
    with check (igreja_id = public.current_igreja_id()
        and igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid
        and session_user not in ('authenticator','authenticated','anon'));

create or replace function public.pedidos_lideranca_preservar_historico()
returns trigger language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
    if tg_op = 'INSERT' then
        if new.decidida_em is not null or new.decisor_id is not null
            or new.resultado_id is not null then
            raise exception 'Pedido novo deve estar pendente' using errcode = '23514';
        end if;
        return new;
    end if;

    if (new.igreja_id, new.id, new.autor_id, new.pessoa_id, new.celula_id,
        new.lider_anterior_id, new.nome, new.bairro, new.cobertura, new.criada_em)
        is distinct from
       (old.igreja_id, old.id, old.autor_id, old.pessoa_id, old.celula_id,
        old.lider_anterior_id, old.nome, old.bairro, old.cobertura, old.criada_em)
        or old.decidida_em is not null or new.decidida_em is null
        or new.decisor_id is null or new.decisor_id = old.autor_id
        or new.resultado_id is null
        or (old.celula_id is not null and new.resultado_id <> old.celula_id)
        or not exists (
            select 1 from public.celulas c
            where c.igreja_id = old.igreja_id and c.id = new.resultado_id
                and c.lider_id = old.pessoa_id and c.ativo
        ) then
        raise exception 'Pedido admite somente aprovação única' using errcode = '23514';
    end if;
    return new;
end
$$;

revoke all on function public.pedidos_lideranca_preservar_historico()
    from public, anon, authenticated, service_role;
create or replace trigger pedidos_lideranca_historico before insert or update
    on public.pedidos_lideranca for each row
    execute function public.pedidos_lideranca_preservar_historico();

revoke all on public.pedidos_lideranca from public, anon, authenticated, service_role;
revoke all (igreja_id, id, autor_id, pessoa_id, celula_id, lider_anterior_id,
    nome, bairro, cobertura, criada_em, decidida_em, decisor_id, resultado_id)
    on public.pedidos_lideranca from public, anon, authenticated, service_role;
grant select (igreja_id, id, autor_id, pessoa_id, celula_id, lider_anterior_id,
    nome, bairro, cobertura, criada_em, decidida_em, resultado_id)
    on public.pedidos_lideranca to authenticated;
grant insert (igreja_id, id, autor_id, pessoa_id, celula_id, lider_anterior_id, nome, bairro, cobertura)
    on public.pedidos_lideranca to authenticated;
grant update (decidida_em, decisor_id, resultado_id) on public.pedidos_lideranca to authenticated;

-- Volta: retirar os callers e conservar a tabela e o histórico.
