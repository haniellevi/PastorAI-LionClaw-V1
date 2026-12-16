-- CAP55b — convite de fonovisita com aceite em 24h (consolidacao_convites).
--
-- Escopo: SOMENTE a tabela nova e seus objetos próprios (constraints, índices,
-- gatilho de transição da própria tabela, RLS e grants). Nada é criado ou
-- alterado em consolidacoes, app_users, pessoas ou em qualquer outra tabela
-- existente: nenhuma coluna, constraint, gatilho, policy ou grant.
--
-- Pré-condição física: as chaves UNIQUE (igreja_id, id) de consolidacoes e de
-- app_users precisam existir (confirmadas em PROD pelo recibo CAP55b C1). Se
-- faltarem, a migration ABORTA com erro claro e não cria a chave. A cadeia de
-- migrations do repositório não cria consolidacoes_igreja_id_id_key; nesse
-- estado o aborto é o resultado correto.
--
-- Regras de negócio (convite só promove no aceite dentro de 24h; encerramento
-- por atribuição direta, conclusão, abandono e marco de ativação) ficam no
-- backend. Esta migration só garante integridade e imutabilidade do histórico.
begin;

do $pre$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint c
    where c.conrelid = to_regclass('public.consolidacoes')
      and c.conname = 'consolidacoes_igreja_id_id_key'
      and c.contype = 'u'
      and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (igreja_id, id)'
  ) then
    raise exception 'CAP55b pre-condicao: consolidacoes_igreja_id_id_key UNIQUE (igreja_id, id) ausente'
      using errcode = '55000';
  end if;

  if not exists (
    select 1
    from pg_catalog.pg_constraint c
    where c.conrelid = to_regclass('public.app_users')
      and c.conname = 'app_users_igreja_id_id_key'
      and c.contype = 'u'
      and pg_catalog.pg_get_constraintdef(c.oid) = 'UNIQUE (igreja_id, id)'
  ) then
    raise exception 'CAP55b pre-condicao: app_users_igreja_id_id_key UNIQUE (igreja_id, id) ausente'
      using errcode = '55000';
  end if;

  if to_regclass('public.igrejas') is null then
    raise exception 'CAP55b pre-condicao: tabela igrejas ausente' using errcode = '55000';
  end if;

  if to_regprocedure('public.current_igreja_id()') is null then
    raise exception 'CAP55b pre-condicao: funcao current_igreja_id() ausente'
      using errcode = '55000';
  end if;

  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    raise exception 'CAP55b pre-condicao: papel authenticated ausente' using errcode = '55000';
  end if;

  if to_regclass('public.consolidacao_convites') is not null
     or to_regclass('public.consolidacao_atribuicoes') is not null
     or to_regprocedure('public.fn_consolidacao_convites_transicao()') is not null then
    raise exception 'CAP55b pre-condicao: objeto candidato ou legado ja existe'
      using errcode = '42P07';
  end if;
end
$pre$;

create table public.consolidacao_convites (
  id uuid primary key default gen_random_uuid(),
  igreja_id uuid not null references public.igrejas (id) on delete cascade,
  consolidacao_id uuid not null,
  -- Destinatário do convite (quem pode aceitar).
  responsavel_id uuid not null,
  -- Responsável efetivo no momento do convite (pode não existir). O aceite só
  -- promove se o responsável atual ainda for este ("comparar e trocar").
  responsavel_anterior_id uuid,
  -- Quem registrou o convite (coordenação).
  atribuida_por uuid not null,
  status text not null default 'atribuida',
  autoatribuicao boolean not null default false,
  criada_em timestamptz not null default now(),
  prazo_aceite timestamptz not null,
  encerrado_em timestamptz,
  constraint consolidacao_convites_igreja_id_id_key unique (igreja_id, id),
  constraint consolidacao_convites_tenant_consolidacao_fkey
    foreign key (igreja_id, consolidacao_id)
    references public.consolidacoes (igreja_id, id) on delete cascade,
  constraint consolidacao_convites_tenant_responsavel_fkey
    foreign key (igreja_id, responsavel_id)
    references public.app_users (igreja_id, id),
  constraint consolidacao_convites_tenant_responsavel_anterior_fkey
    foreign key (igreja_id, responsavel_anterior_id)
    references public.app_users (igreja_id, id),
  constraint consolidacao_convites_tenant_atribuida_por_fkey
    foreign key (igreja_id, atribuida_por)
    references public.app_users (igreja_id, id),
  constraint consolidacao_convites_status_chk check (
    status in ('atribuida', 'aceita', 'recusada', 'expirada', 'substituida', 'obsoleta')
  ),
  constraint consolidacao_convites_prazo_chk check (
    prazo_aceite = criada_em + interval '24 hours'
  ),
  constraint consolidacao_convites_encerramento_chk check (
    (status = 'atribuida') = (encerrado_em is null)
  ),
  constraint consolidacao_convites_encerrado_em_chk check (
    encerrado_em is null or encerrado_em >= criada_em
  ),
  constraint consolidacao_convites_autoatribuicao_chk check (
    not autoatribuicao or (status = 'aceita' and responsavel_id = atribuida_por)
  )
);

comment on table public.consolidacao_convites is
  'CAP55b: convite de fonovisita (aceite em 24h). Histórico imutável após encerramento; sem DELETE para authenticated.';

-- No máximo um convite pendente por consolidação.
create unique index consolidacao_convites_pendente_uidx
  on public.consolidacao_convites (igreja_id, consolidacao_id)
  where status = 'atribuida';

create index consolidacao_convites_consolidacao_criada_idx
  on public.consolidacao_convites (igreja_id, consolidacao_id, criada_em);

-- Índices das FKs compostas para app_users (checagem NO ACTION e leitura).
create index consolidacao_convites_responsavel_idx
  on public.consolidacao_convites (igreja_id, responsavel_id);
create index consolidacao_convites_responsavel_anterior_idx
  on public.consolidacao_convites (igreja_id, responsavel_anterior_id)
  where responsavel_anterior_id is not null;
create index consolidacao_convites_atribuida_por_idx
  on public.consolidacao_convites (igreja_id, atribuida_por);

-- Transição: só sai de 'atribuida' para um estado final; nenhuma coluna de
-- identidade, origem ou prazo muda. Estado final é imutável.
create function public.fn_consolidacao_convites_transicao()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $fn$
begin
  if old.status <> 'atribuida' then
    raise exception 'convite encerrado e imutavel' using errcode = '55000';
  end if;
  if new.status not in ('aceita', 'recusada', 'expirada', 'substituida', 'obsoleta') then
    raise exception 'transicao de convite invalida' using errcode = '22023';
  end if;
  if (new.id, new.igreja_id, new.consolidacao_id, new.responsavel_id,
      new.responsavel_anterior_id, new.atribuida_por, new.autoatribuicao,
      new.criada_em, new.prazo_aceite)
     is distinct from
     (old.id, old.igreja_id, old.consolidacao_id, old.responsavel_id,
      old.responsavel_anterior_id, old.atribuida_por, old.autoatribuicao,
      old.criada_em, old.prazo_aceite) then
    raise exception 'campos de origem do convite sao imutaveis' using errcode = '55000';
  end if;
  return new;
end;
$fn$;

revoke all on function public.fn_consolidacao_convites_transicao() from public;

create trigger trg_consolidacao_convites_transicao
  before update on public.consolidacao_convites
  for each row execute function public.fn_consolidacao_convites_transicao();

alter table public.consolidacao_convites enable row level security;
alter table public.consolidacao_convites force row level security;

create policy tenant_isolation on public.consolidacao_convites
  for all to authenticated
  using (igreja_id = public.current_igreja_id())
  with check (igreja_id = public.current_igreja_id());

-- Grants estreitos: também anula privilégios padrão herdados do provedor.
revoke all on table public.consolidacao_convites from public;
revoke all on table public.consolidacao_convites from authenticated;
do $grants$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    execute 'revoke all on table public.consolidacao_convites from anon';
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    execute 'revoke all on table public.consolidacao_convites from service_role';
  end if;
end
$grants$;
grant select, insert, update on table public.consolidacao_convites to authenticated;

do $post$
begin
  if not exists (
    select 1 from pg_catalog.pg_class
    where oid = to_regclass('public.consolidacao_convites')
      and relrowsecurity and relforcerowsecurity
  ) then
    raise exception 'CAP55b pos-condicao: RLS forcada ausente' using errcode = '55000';
  end if;
  if has_table_privilege('authenticated', 'public.consolidacao_convites', 'DELETE')
     or has_table_privilege('authenticated', 'public.consolidacao_convites', 'TRUNCATE')
     or not has_table_privilege('authenticated', 'public.consolidacao_convites', 'SELECT, INSERT, UPDATE') then
    raise exception 'CAP55b pos-condicao: grants de authenticated divergentes' using errcode = '55000';
  end if;
  if (
    select count(*) from pg_catalog.pg_constraint
    where conrelid = to_regclass('public.consolidacao_convites') and contype = 'f'
  ) <> 5 then
    raise exception 'CAP55b pos-condicao: FKs divergentes' using errcode = '55000';
  end if;
end
$post$;

commit;

-- ROLLBACK (manual, nunca automático; exige autorização própria):
-- 1. Fechar a chave CONSOLIDACAO_CONVITES_ATIVO_DESDE e registrar o fechamento
--    (runbook docs/ops/CAP55B-CONVITES-RUNBOOK.md); voltar o backend se preciso.
-- 2. A tabela fica parada, com o histórico. Não promover pendências, não
--    alterar consolidacoes.
-- 3. Remoção física só com dados exportados e decisão própria:
--      drop table public.consolidacao_convites;
--      drop function public.fn_consolidacao_convites_transicao();
--    e retirar o nome desta migration do ledger no mesmo ato autorizado.
