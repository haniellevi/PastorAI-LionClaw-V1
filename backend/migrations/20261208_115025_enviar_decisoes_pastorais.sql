-- CAP58c E3: somente persistência; sem caller ou alteração de liderança.
set local lock_timeout = '2s';

create table public.enviar_avaliacoes (
    id uuid primary key,
    igreja_id uuid not null references public.igrejas(id) on delete cascade,
    pessoa_id uuid not null,
    autor_id uuid not null,
    ordem bigint generated always as identity unique,
    decisao text not null,
    origem text not null,
    -- Motivo canônico: comprimento após trim, com união explícita dos
    -- caracteres de espaço do trim da UI e strip do Python.
    motivo text not null check (
        char_length(motivo) between 1 and 300
        and char_length(motivo) = char_length(btrim(motivo,
            U&'\0009\000A\000B\000C\000D\001C\001D\001E\001F\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'))
    ),
    criada_em timestamptz not null default clock_timestamp(),
    versao_regras text not null default 'enviar-sem-criterios-v0'
        check (versao_regras = 'enviar-sem-criterios-v0'),
    retifica_avaliacao_id uuid,
    check ((decisao = 'nao_apto' and origem = 'avaliacao')
        or (decisao = 'apto' and origem = 'legado')),
    check (retifica_avaliacao_id is distinct from id),
    unique (igreja_id, pessoa_id, id),
    foreign key (igreja_id, pessoa_id) references public.pessoas(igreja_id, id) on delete cascade,
    foreign key (igreja_id, autor_id) references public.app_users(igreja_id, id),
    foreign key (igreja_id, pessoa_id, retifica_avaliacao_id)
        references public.enviar_avaliacoes(igreja_id, pessoa_id, id)
);
create index enviar_avaliacoes_historia_idx on public.enviar_avaliacoes (igreja_id, pessoa_id, ordem desc);
create index enviar_avaliacoes_autor_idx on public.enviar_avaliacoes (igreja_id, autor_id);
create index enviar_avaliacoes_retifica_idx on public.enviar_avaliacoes (igreja_id, pessoa_id, retifica_avaliacao_id);

-- Um evento por decisão, sem duplicar motivo, autor ou estado: a decisão
-- imutável é a fonte dos atributos. A referência composta é o próprio evento.
create table public.enviar_eventos (
    igreja_id uuid not null references public.igrejas(id) on delete cascade,
    pessoa_id uuid not null,
    avaliacao_id uuid primary key,
    ordem bigint generated always as identity unique,
    criado_em timestamptz not null default clock_timestamp(),
    foreign key (igreja_id, pessoa_id, avaliacao_id)
        references public.enviar_avaliacoes(igreja_id, pessoa_id, id) on delete cascade
);
create index enviar_eventos_historia_idx on public.enviar_eventos (igreja_id, pessoa_id, ordem desc);

-- A referência tem de ser anterior na história; a FK valida o mesmo par.
-- A vigência e a indicação administrativa serão revalidadas pelo caller E5
-- numa transação de negócio; esta migration não cria esse caller.
create function public.enviar_validar_retificacao() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    if new.retifica_avaliacao_id is not null and not exists (
        select 1 from public.enviar_avaliacoes
        where igreja_id = new.igreja_id and pessoa_id = new.pessoa_id
          and id = new.retifica_avaliacao_id and ordem < new.ordem
    ) then
        raise exception 'Retificação exige decisão anterior' using errcode = '23514';
    end if;
    return new;
end;
$$;
create trigger enviar_validar_retificacao before insert on public.enviar_avaliacoes
    for each row execute function public.enviar_validar_retificacao();

-- Padrão de append-only da trilha de consentimento e exclusão de tenant.
-- A referência Pessoa CASCADE permite a remoção integral legada antes de
-- desassociar autores PlatformAdmin. Não se concede DELETE à aplicação.
create function public.enviar_preservar_registro() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
    if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
        return old;
    end if;
    raise exception 'Registro pastoral imutável' using errcode = '55000';
end;
$$;
create trigger enviar_avaliacoes_immutavel before update or delete on public.enviar_avaliacoes
    for each row execute function public.enviar_preservar_registro();
create trigger enviar_eventos_immutavel before update or delete on public.enviar_eventos
    for each row execute function public.enviar_preservar_registro();

-- Mesmo padrão de função de trigger SECURITY DEFINER com search_path fixo
-- da base R1. A execução requer confirmação física do proprietário efetivo
-- e FORCE RLS antes da homologação; não criar papel nem política adicional.
create function public.enviar_registrar_evento() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
    insert into public.enviar_eventos (igreja_id, pessoa_id, avaliacao_id)
        values (new.igreja_id, new.pessoa_id, new.id);
    return new;
end;
$$;
create trigger enviar_registrar_evento after insert on public.enviar_avaliacoes
    for each row execute function public.enviar_registrar_evento();

revoke all on function public.enviar_validar_retificacao() from public, anon, authenticated, service_role;
revoke all on function public.enviar_preservar_registro() from public, anon, authenticated, service_role;
revoke all on function public.enviar_registrar_evento() from public, anon, authenticated, service_role;

alter table public.enviar_avaliacoes enable row level security;
alter table public.enviar_avaliacoes force row level security;
alter table public.enviar_eventos enable row level security;
alter table public.enviar_eventos force row level security;
-- Mesmo predicado de tenant da migration responsabilidades_setor (base R1).
create policy tenant_isolation on public.enviar_avaliacoes for all to authenticated
    using (igreja_id = public.current_igreja_id() and igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid and session_user not in ('authenticator','authenticated','anon'))
    with check (igreja_id = public.current_igreja_id() and igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid and session_user not in ('authenticator','authenticated','anon'));
create policy tenant_isolation on public.enviar_eventos for select to authenticated
    using (igreja_id = public.current_igreja_id() and igreja_id = nullif(current_setting('app.tenant_igreja_id', true), '')::uuid and session_user not in ('authenticator','authenticated','anon'));
revoke all on public.enviar_avaliacoes, public.enviar_eventos from public, anon, authenticated, service_role;
grant select on public.enviar_avaliacoes, public.enviar_eventos to authenticated;
grant insert (id, igreja_id, pessoa_id, autor_id, decisao, origem, motivo, retifica_avaliacao_id)
    on public.enviar_avaliacoes to authenticated;
-- As sequências identity de ordem herdam os default privileges do esquema.
-- O INSERT gera a ordem sem checar privilégio na sequência; ninguém da
-- aplicação precisa de USAGE, SELECT ou UPDATE (setval reordenaria a história).
revoke all on sequence public.enviar_avaliacoes_ordem_seq, public.enviar_eventos_ordem_seq
    from public, anon, authenticated, service_role;

-- Retorno: restaurar callers anteriores, manter ambas as tabelas e toda a
-- história. Sem DROP ou DML de reversão.
