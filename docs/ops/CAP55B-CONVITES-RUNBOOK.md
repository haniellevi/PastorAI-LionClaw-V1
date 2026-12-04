# CAP55b — Runbook da chave de convites (ativar, retornar, reativar)

Convite de fonovisita com aceite em 24h. A chave nasce **fechada**. Nada aqui
autoriza ativar: cada passo em DEV/PROD exige autorização própria e recibo.

## Variáveis

| Variável | Papel | Vazio |
|---|---|---|
| `CONSOLIDACAO_CONVITES_ATIVO_DESDE` | Marco de continuidade (ISO-8601 **com fuso**) | chave fechada |
| `CONSOLIDACAO_CONVITES_ULTIMO_FECHAMENTO` | Recibo do último fechamento (ISO-8601 com fuso) | sem fechamento anterior |

A chave só abre quando **todas** valem:
- `ATIVO_DESDE` é válido, tem fuso e não está no futuro;
- se `ULTIMO_FECHAMENTO` estiver preenchido, ele é válido e `ATIVO_DESDE` é
  **estritamente posterior** a ele.

Qualquer outro caso = fechada: as 3 rotas `/consolidacao/convites*` dão 404 e a
atribuição direta é a legada (não toca a tabela de convites).

A chave é lida **por processo** do backend. Toda troca de valor só vale depois
de reiniciar **todos** os processos/réplicas (ver "Topologia").

## Quem vê o quê na lista (`GET /consolidacao/convites`)

- Coordenação (admin, pastor, lider_consol): consolidações abertas da igreja,
  dentro do escopo de pipeline já existente.
- lider_g12 e lider_celula: só as consolidações abertas em que são o
  responsável, ou em que têm um convite **válido** destinado a si (pendente,
  posterior ao marco, dentro do prazo e sem troca de responsável depois do
  convite) — e sempre dentro do próprio escopo de pipeline. Sem nenhuma: lista
  vazia (200). Nenhum papel, campo ou audiência novo.

## Pré-condições de ativação (gate de schema)

1. Migration `20261204_210000_consolidacao_convites.sql` aplicada no ambiente
   (ela aborta se faltar `consolidacoes_igreja_id_id_key` ou
   `app_users_igreja_id_id_key`). Em PROD: backup antes e revisão da Sarah.
2. BE com este candidato publicado e saudável com a chave **fechada**.

### Gates futuros de schema (planejados; nada aqui executa agora)

- **O CI não prova a aplicação da migration.** No CI a chave
  `consolidacoes_igreja_id_id_key` não existe e a migration aborta de propósito.
  A prova de aplicação são os logs anexados do Lab-FIX (cadeia do repositório +
  chave espelhando o recibo C1) e do Lab-HIST (projeção do schema de PROD).
- Antes de DEV **e** antes de PROD, cada um com autorização própria: rodar o
  preflight somente leitura C1/C2/C5/C6/C8 do plano 291e457b no ambiente alvo e
  anexar o recibo. Qualquer divergência = parar.
- **Ledger:** o Lab-HIST não tem os 78 nomes de `schema_migrations`; ele não
  prova paridade de ledger com PROD e não deve ser citado como tal. A
  conferência do ledger real faz parte do preflight do ambiente alvo.

## Ativar

1. Ler a hora do banco: `select clock_timestamp();` → `T_ativ`.
2. Definir `CONSOLIDACAO_CONVITES_ATIVO_DESDE=T_ativ` (manter
   `ULTIMO_FECHAMENTO` como está). Reiniciar **todos** os processos.
3. Conferir em cada processo (ver "Topologia"): `GET /consolidacao/convites`
   com coordenação responde 200.
4. Registrar no recibo: `T_ativ`, quem autorizou, SHA do BE.

## Retorno (rollback do BE ou desligar a função)

No **mesmo ato**:
1. Ler a hora do banco: `select clock_timestamp();` → `T_fech`.
2. Definir `CONSOLIDACAO_CONVITES_ULTIMO_FECHAMENTO=T_fech`. Isso fecha a chave
   mesmo que `ATIVO_DESDE` continue preenchido. Reiniciar **todos** os processos.
3. Se for voltar ao BE antigo, publicar depois do passo 2.
4. Conferir em cada processo (ver "Topologia"): `GET /consolidacao/convites`
   responde 404.
5. Registrar `T_fech` no recibo. **Sem recibo, não há reativação.**

### Retorno de emergência (imagem trocada antes do recibo)

Se a imagem do BE foi trocada às pressas sem seguir os passos acima, o recibo
de fechamento é obrigatório antes de qualquer reativação e `T_fech` **não pode
ser anterior ao instante da troca de imagem**. Se esse instante for
desconhecido, usar a hora atual do banco (`select clock_timestamp();`) como
`T_fech`. Depois, mesmo fechamento e mesma conferência de topologia acima.

### Topologia (ativação e fechamento)

Antes de declarar a chave aberta ou fechada: listar todos os processos/réplicas
do backend que servem a API, reiniciar todos depois da troca de variável e
conferir a resposta esperada (200 aberta, 404 fechada) em cada um. Processo não
conferido = estado desconhecido = não declarar. Registrar a lista no recibo.

Não há DDL no retorno. A tabela fica parada com o histórico. Pendências ficam
`atribuida` no banco e nunca promovem ninguém depois (ver reativação).

## Reativar

1. Ter em mãos o recibo do último fechamento (`T_fech`). Sem ele, **parar**.
2. Ler a hora do banco: `T_reat` (precisa ser maior que `T_fech`).
3. Definir `CONSOLIDACAO_CONVITES_ATIVO_DESDE=T_reat`, manter
   `ULTIMO_FECHAMENTO=T_fech`. Reiniciar **todos** os processos.
4. Conferir 200 em cada processo. Convites criados antes de `T_reat` aparecem `obsoleta` e são
   gravados `obsoleta` na primeira escrita; nenhum é revivido.
5. Registrar `T_reat` no recibo.

Marco igual ou anterior a `T_fech`, ausente, inválido ou no futuro: a chave
continua fechada (testado).

## Proibido

- `DROP`, `DELETE` ou `TRUNCATE` em `consolidacao_convites`.
- Mudar status de convite à mão, "limpar" ou promover pendências.
- Reaproveitar um marco antigo depois de um fechamento.

## Impacto declarado: FKs `NO ACTION` para `app_users`

`responsavel_id`, `responsavel_anterior_id` e `atribuida_por` referenciam
`app_users (igreja_id, id)` sem ação. Efeito:
- apagar diretamente um `app_user` citado em convite é **bloqueado** (23503);
- mudar o `igreja_id` desse usuário (desligar admin de plataforma) também,
  enquanto houver convite dele;
- a exclusão de igreja do app (`delete_tenant_locally`) apaga as pessoas antes
  de desligar admins; as consolidações e os convites saem em cascata, então a
  exclusão segue funcionando. Ensaiado no Lab-FIX (FK real para
  `consolidacoes`, dados fictícios, convite pendente e recusado citando admin
  de plataforma): igreja, consolidações e convites saíram, o admin ficou
  preservado sem igreja e a igreja de controle ficou intacta. **Não ensaiado no
  Lab-HIST** (o schema de PROD tem `app_users.igreja_id NOT NULL` e não tem o
  gatilho de admin de plataforma, divergência anterior a este recorte): gate
  antes de PROD.

## Remoção física (fora deste runbook)

Só com dados exportados e decisão autorizada própria; os comandos estão como
comentário no fim da migration.
