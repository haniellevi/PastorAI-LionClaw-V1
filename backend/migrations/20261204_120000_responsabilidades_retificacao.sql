-- CAP07a R4: retificação auditada de responsabilidade (complemento único de
-- 20261021_100000_responsabilidades_setor.sql, que segue byte a byte).
-- Anular preserva a linha (autor, motivo, hora do servidor) e libera o período;
-- a correção opcional aponta para a linha anulada. Sem DELETE e sem edição livre.
-- Requer PostgreSQL >= 15 (ON DELETE SET NULL com lista de colunas).
set lock_timeout='2s';

alter table public.responsabilidades_setor
 add column anulada_em timestamptz,
 add column anulada_por uuid,
 add column anulacao_motivo text,
 add column retifica_id uuid,
 add constraint responsabilidades_setor_anulacao_completa check(
  (anulada_em is null and anulada_por is null and anulacao_motivo is null)
  or (anulada_em is not null and anulada_por is not null
      and anulacao_motivo = btrim(anulacao_motivo)
      and char_length(anulacao_motivo) between 10 and 500)),
 add constraint responsabilidades_setor_igreja_id_id_key unique(igreja_id,id),
 add constraint responsabilidades_setor_anulada_por_fkey
  foreign key(igreja_id,anulada_por) references public.app_users(igreja_id,id);

-- Exclusão física aprovada da Pessoa da linha anulada desfaz só o vínculo da
-- correção (que é de outra Pessoa e permanece); igreja_id não é tocado.
alter table public.responsabilidades_setor
 add constraint responsabilidades_setor_retifica_fkey
  foreign key(igreja_id,retifica_id) references public.responsabilidades_setor(igreja_id,id)
  on delete set null (retifica_id);
create unique index responsabilidades_setor_retifica_unica
 on public.responsabilidades_setor(retifica_id) where retifica_id is not null;

-- Troca da exclusão na mesma transação: nunca há janela sem a garantia.
alter table public.responsabilidades_setor
 drop constraint responsabilidades_setor_igreja_id_setor_daterange_excl;
alter table public.responsabilidades_setor
 add constraint responsabilidades_setor_vigencia_excl
  exclude using gist (igreja_id with =, setor with =, daterange(inicio,fim,'[)') with &&)
  where (anulada_em is null);

-- Duas transições, cada uma única e separada: encerramento e anulação.
create or replace function public.responsabilidade_preservar_historico() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
 -- FK ON DELETE SET NULL (retifica_id): a linha anulada referida deixou de existir.
 if old.retifica_id is not null and new.retifica_id is null
    and (new.id,new.igreja_id,new.pessoa_id,new.setor,new.inicio,new.fim,new.atribuida_por,new.criada_em,
         new.encerrada_por,new.encerrada_em,new.anulada_em,new.anulada_por,new.anulacao_motivo)
    is not distinct from
        (old.id,old.igreja_id,old.pessoa_id,old.setor,old.inicio,old.fim,old.atribuida_por,old.criada_em,
         old.encerrada_por,old.encerrada_em,old.anulada_em,old.anulada_por,old.anulacao_motivo)
    and not exists (select 1 from public.responsabilidades_setor r where r.id=old.retifica_id) then
  return new;
 end if;
 if (new.id,new.igreja_id,new.pessoa_id,new.setor,new.inicio,new.atribuida_por,new.criada_em,new.retifica_id)
    is distinct from (old.id,old.igreja_id,old.pessoa_id,old.setor,old.inicio,old.atribuida_por,old.criada_em,old.retifica_id)
    or old.anulada_em is not null then
  raise exception 'Responsabilidade admite somente encerramento ou anulação únicos' using errcode='23514';
 end if;
 if (new.anulada_por,new.anulacao_motivo,new.anulada_em) is distinct from (old.anulada_por,old.anulacao_motivo,old.anulada_em) then
  if (new.fim,new.encerrada_por,new.encerrada_em) is distinct from (old.fim,old.encerrada_por,old.encerrada_em)
     or new.anulada_por is null or new.anulacao_motivo is null then
   raise exception 'Anulação é única e separada do encerramento' using errcode='23514';
  end if;
  new.anulada_em := clock_timestamp();  -- hora do servidor; valor do cliente é ignorado
  return new;
 end if;
 if old.encerrada_em is not null or new.encerrada_em is null or new.encerrada_por is null
    or new.fim is null or (old.fim is not null and new.fim > old.fim) then
  raise exception 'Responsabilidade admite somente encerramento único' using errcode='23514';
 end if;
 return new;
end $$;

-- Linha nasce válida; correção só aponta para linha já anulada do mesmo tenant.
create function public.responsabilidade_validar_insercao() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
 if new.anulada_em is not null or new.anulada_por is not null or new.anulacao_motivo is not null then
  raise exception 'Responsabilidade não nasce anulada' using errcode='23514';
 end if;
 if new.retifica_id is not null and not exists (
    select 1 from public.responsabilidades_setor r
    where r.igreja_id=new.igreja_id and r.id=new.retifica_id and r.anulada_em is not null) then
  raise exception 'Correção exige responsabilidade anulada da mesma igreja' using errcode='23514';
 end if;
 return new;
end $$;
create trigger responsabilidade_insercao before insert on public.responsabilidades_setor
 for each row execute function public.responsabilidade_validar_insercao();
revoke all on function public.responsabilidade_validar_insercao() from public,anon,authenticated,service_role;
revoke all on function public.responsabilidade_preservar_historico() from public,anon,authenticated,service_role;

-- Privilégios: só colunas da anulação (hora vem do trigger) e o vínculo na inserção.
revoke all on public.responsabilidades_setor from public,anon,authenticated,service_role;
grant select on public.responsabilidades_setor to authenticated;
grant insert(igreja_id,pessoa_id,setor,inicio,fim,atribuida_por,retifica_id) on public.responsabilidades_setor to authenticated;
grant update(fim,encerrada_por,encerrada_em,anulada_por,anulacao_motivo) on public.responsabilidades_setor to authenticated;
-- Rollback: código para versão sem leitura da tabela (CAP28a) ou ciente da
-- retificação com escrita fechada. Não remover colunas nem dados.
