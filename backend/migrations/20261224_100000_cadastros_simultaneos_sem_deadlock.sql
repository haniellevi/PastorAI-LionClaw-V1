-- Dois cadastros ao mesmo tempo na mesma igreja, sem choque de travas.
--
-- Quem insere uma pessoa já segura a igreja com FOR KEY SHARE (chave estrangeira).
-- O gatilho pedia a mesma linha com FOR UPDATE, que espera esse KEY SHARE: dois
-- cadastros simultâneos esperavam um pelo outro e o PostgreSQL derrubava um (40P01).
-- FOR NO KEY UPDATE convive com a chave estrangeira e continua excluindo outro
-- gatilho, o checkout e o painel master, que usam FOR UPDATE.
--
-- A função é a de 20260810_042300 com essa única linha trocada. Gatilho, contagem
-- e regra de plano não mudam, e a reconciliação daquele arquivo não se repete.

create or replace function public.fn_subscription_autoupgrade()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_igreja_id uuid;
  v_igreja_plano text;
  v_igreja_preco numeric(10,2);
  v_igreja_limite int;
  v_total int;
  v_sub_snapshot public.subscriptions%rowtype;
  v_sub public.subscriptions%rowtype;
  v_novo_plano text;
  v_novo_limite int;
  v_novo_preco numeric(10,2);
  v_inserted_operation_id uuid;
  v_locked_operation_id uuid;
begin
  if tg_op = 'DELETE' then
    v_igreja_id := old.igreja_id;
  else
    v_igreja_id := new.igreja_id;
  end if;

  -- A concessão master em igrejas.plano é a autoridade do entitlement. Trava
  -- primeiro a Igreja; checkout e painel master usam a mesma primeira linha.
  select i.plano into v_igreja_plano
    from public.igrejas i
   where i.id = v_igreja_id
   for no key update of i;
  if not found then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  -- Todos os planos possivelmente tocados são travados em ordem estável, igual
  -- ao helper Python lock_plan_rows_for_billing.
  perform 1
    from public.planos p
   where p.codigo = v_igreja_plano
      or p.codigo in ('ate_100', '101_200', 'acima_201')
   order by p.codigo
   for update of p;

  select p.preco_mensal, p.limite_pessoas
    into v_igreja_preco, v_igreja_limite
    from public.planos p
   where p.codigo = v_igreja_plano;

  -- Snapshot sem row lock: ele serve apenas para decidir se existe uma
  -- operação correspondente a reservar. A Subscription só será travada depois
  -- da operação, preservando o sufixo canônico usado pela reconciliação.
  select * into v_sub_snapshot
    from public.subscriptions s
   where s.igreja_id = v_igreja_id;
  if not found then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  select count(*) into v_total
    from public.pessoas
   where igreja_id = v_igreja_id
     and arquivada_em is null
     and coalesce(sem_interesse, false) is false
     and tipo in ('membro', 'discipulo', 'lider', 'pastor');

  -- Catálogo ausente é estado inválido e falha fechado sem reatribuir plano.
  if v_igreja_preco is null then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  -- Descobre o alvo a partir do snapshot, ainda sem tocar a Subscription. Se
  -- houver recorrência remota, reserva a operação antes do row lock final.
  if v_igreja_preco > 0
     and v_sub_snapshot.limite is not null
     and v_total > v_sub_snapshot.limite then
    select p.codigo, p.preco_mensal, p.limite_pessoas
      into v_novo_plano, v_novo_preco, v_novo_limite
      from public.planos p
     where p.ativo is true
       and p.codigo in ('ate_100', '101_200', 'acima_201')
       and p.preco_mensal > 0
       and (p.limite_pessoas is null or v_total <= p.limite_pessoas)
       and case p.codigo
             when 'ate_100' then 1
             when '101_200' then 2
             when 'acima_201' then 3
             else 999
           end > case v_sub_snapshot.plano
             when 'ate_100' then 1
             when '101_200' then 2
             when 'acima_201' then 3
             else 999
           end
     order by case p.codigo
       when 'ate_100' then 1
       when '101_200' then 2
       when 'acima_201' then 3
       else 999
     end
     limit 1;
  end if;

  if v_novo_plano is not null
     and v_novo_preco is not null
     and v_sub_snapshot.asaas_subscription_id is not null then
    insert into public.billing_plan_change_operations
      (subscription_id, asaas_subscription_id, from_plano, to_plano,
       to_preco, to_limite, to_descricao, origin, status, notify_status)
    values
      (v_sub_snapshot.id, v_sub_snapshot.asaas_subscription_id,
       v_sub_snapshot.plano, v_novo_plano, v_novo_preco, v_novo_limite,
       'PastorAI — plano ' || v_novo_plano,
       'autoupgrade', 'prepared', 'pending')
    on conflict (subscription_id)
      where status in ('prepared','processing','reconciling')
      do nothing
    returning id into v_inserted_operation_id;
  end if;

  -- Uma operação manual/automática já aberta também é o slot correspondente.
  -- Trave-a mesmo nos ramos cortesia/local antes de tocar a Subscription.
  select o.id into v_locked_operation_id
    from public.billing_plan_change_operations o
   where o.subscription_id = v_sub_snapshot.id
     and o.status in ('prepared','processing','reconciling')
   order by o.created_at, o.id
   limit 1
   for update of o;

  select * into v_sub
    from public.subscriptions s
   where s.id = v_sub_snapshot.id
     and s.igreja_id = v_igreja_id
   for update of s;
  if not found then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  -- Cortesia da Igreja sempre vence um snapshot histórico pago da Subscription.
  -- Mantém apenas o espelho local coerente; nunca cria/cancela cobrança remota.
  if v_igreja_preco <= 0 then
    update public.subscriptions
       set pessoas = v_total,
           plano = v_igreja_plano,
           limite = v_igreja_limite
     where id = v_sub.id;
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  update public.subscriptions
     set pessoas = v_total
   where id = v_sub.id;

  -- Revalida o alvo com a Subscription agora travada. Planos e Igreja seguem
  -- bloqueados; qualquer reserva criada por este trigger é corrigida ou
  -- removida no mesmo commit, sem estado parcial visível.
  v_novo_plano := null;
  v_novo_preco := null;
  v_novo_limite := null;
  if v_sub.limite is not null and v_total > v_sub.limite then
    select p.codigo, p.preco_mensal, p.limite_pessoas
      into v_novo_plano, v_novo_preco, v_novo_limite
      from public.planos p
     where p.ativo is true
       and p.codigo in ('ate_100', '101_200', 'acima_201')
       and p.preco_mensal > 0
       and (p.limite_pessoas is null or v_total <= p.limite_pessoas)
       and case p.codigo
             when 'ate_100' then 1
             when '101_200' then 2
             when 'acima_201' then 3
             else 999
           end > case v_sub.plano
             when 'ate_100' then 1
             when '101_200' then 2
             when 'acima_201' then 3
             else 999
           end
     order by case p.codigo
       when 'ate_100' then 1
       when '101_200' then 2
       when 'acima_201' then 3
       else 999
     end
     limit 1;
  end if;

  if v_inserted_operation_id is not null
     and (v_novo_plano is null or v_sub.asaas_subscription_id is null) then
    delete from public.billing_plan_change_operations
     where id = v_inserted_operation_id;
    v_locked_operation_id := null;
  end if;

  if v_novo_plano is not null and v_novo_preco is not null then
    if v_sub.asaas_subscription_id is null then
      -- Operação aberta legada/ambígua impede promoção local. Sem operação,
      -- esta assinatura é puramente local e pode avançar no mesmo commit.
      if v_locked_operation_id is null then
        update public.subscriptions
           set plano = v_novo_plano,
               limite = v_novo_limite
         where id = v_sub.id;
        update public.igrejas
           set plano = v_novo_plano
         where id = v_igreja_id;
      end if;
    elsif v_inserted_operation_id is not null then
      update public.billing_plan_change_operations
         set asaas_subscription_id = v_sub.asaas_subscription_id,
             from_plano = v_sub.plano,
             to_plano = v_novo_plano,
             to_preco = v_novo_preco,
             to_limite = v_novo_limite,
             to_descricao = 'PastorAI — plano ' || v_novo_plano
       where id = v_inserted_operation_id;
    end if;
    -- Se a recorrência apareceu depois do snapshot e não há operação travada,
    -- falha fechado: atualiza só a contagem; um próximo evento/recovery cria o
    -- claim na ordem correta, nunca depois de já ter travado a Subscription.
  end if;

  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;

revoke all on function public.fn_subscription_autoupgrade()
  from public, anon, authenticated;
grant execute on function public.fn_subscription_autoupgrade() to service_role;

-- Rollback: recriar a função de 20260810_042300 (FOR UPDATE), sem o bloco de
-- reconciliação. Não há dado a desfazer.
