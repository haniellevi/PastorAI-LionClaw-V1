-- CAP-33/58: a Central também recusa um pedido, com o motivo para quem pediu.
-- Quem aprova pelo programa anterior continua funcionando sobre esta tabela.
begin;
set local lock_timeout = '2s';

-- A regra que sai, sem nome próprio na 20261225_030000, pedia resultado_id em todo
-- pedido decidido.
alter table public.pedidos_lideranca
    add column if not exists motivo_recusa text,
    drop constraint if exists pedidos_lideranca_check1,
    drop constraint if exists pedidos_lideranca_decisao_chk,
    add constraint pedidos_lideranca_decisao_chk check (
        (decidida_em is null and decisor_id is null and resultado_id is null
            and motivo_recusa is null)
        or (decidida_em is not null and decisor_id is not null
            and (resultado_id is null) <> (motivo_recusa is null)
            and (motivo_recusa is null or length(btrim(motivo_recusa)) between 1 and 2000))
    );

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
        or (new.motivo_recusa is null and (
            new.resultado_id is null
            or (old.celula_id is not null and new.resultado_id <> old.celula_id)
            or not exists (
                select 1 from public.celulas c
                where c.igreja_id = old.igreja_id and c.id = new.resultado_id
                    and c.lider_id = old.pessoa_id and c.ativo
            ))) then
        raise exception 'Pedido admite uma única decisão' using errcode = '23514';
    end if;
    return new;
end
$$;

-- Coluna nova nasce sem permissão para ninguém; a policy da tabela já vale para ela.
grant select (motivo_recusa), update (motivo_recusa)
    on public.pedidos_lideranca to authenticated;

-- Quem passa a liderar por um pedido sai da célula, e a saída fica nesta trilha. A
-- 20260822_225752 manda esvaziar pessoa_id quando a ficha é apagada, mas criou a coluna
-- obrigatória: bastava uma saída registrada para a igreja não poder mais ser excluída.
alter table public.celula_membro_evento alter column pessoa_id drop not null;

commit;
-- Volta: fechar a chave dos pedidos e voltar só o programa, conservando a coluna e as
-- recusas gravadas. O programa anterior não reabre pedido recusado: o banco não deixa.
-- pessoa_id também continua aceitando vazio: o programa anterior sempre a preenche.
