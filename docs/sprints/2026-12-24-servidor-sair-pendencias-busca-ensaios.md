# Servidor: SAIR para todos, concluir pendências, robô honesto, busca e dois ensaios — 2026-12-24

**Branch:** `haniellevi/igreja12-servidor-2` · **Base:** `1a6ccc25` ·
**Commits:** um por parte e um por acerto, citados abaixo · **Deploy:** não. Só código
e testes locais, com dados inventados e provedores simulados. Sem migration, sem
mudança no painel e sem abrir nenhuma chave.

## O que foi feito

- **SAIR de quem está fora da equipe** (`03834895`). Quem escreve SAIR de um telefone
  fora da lista, ou numa igreja fora da lista, fica marcado com o mesmo registro de
  quem está nela, mesmo que a mensagem chegue atrasada. Não recebe resposta, e nenhuma
  IA é chamada. Repetir não grava de novo. Qualquer outra mensagem de fora continua só
  guardada.
- **Concluir pendência do Hoje** (`95a0f515`). Ação nova, com um texto curto do que foi
  feito, que vira anotação interna na conversa da pessoa. Conclui quem está com a
  pendência, o pastor ou o administrador. O "Escalonamento SLA" fecha junto com a
  pendência que o gerou, por qualquer caminho, e não nasce de novo. Pastor e
  administrador trocam o responsável mesmo com o atual ativo. A lista traz o nome da
  pessoa. O resumo traz os relatórios pendentes com a conta da Central.
- **Robô honesto** (`fe36d886`). Entende "horários dos cultos", "tem culto domingo?",
  "que dia tem culto?" e "qual o horário do culto de domingo?", sem pegar frase que só
  cita culto. No lugar de "Relatório recebido!", diz que por ali ainda não dá para
  gravar e que o relatório é feito no painel, em Minha Célula.
- **Busca no Conhecimento** (`1ba2c4d7`). É a rota que o painel no ar já chama. Só
  acha a versão publicada que a pessoa já pode ler, sem diferenciar acento nem
  maiúscula.
- **Ensaio dos e-mails** (`6c79b3b4`), no modo lista curta. Dois consertos: o Brevo
  recusava o convite de quem tem nome com mais de 70 letras; e "nova senha" agora
  responde igual, e antes de procurar a conta, para qualquer e-mail.
- **Ensaio dos pedidos do líder à Central** (`f74b000d`), os oito tipos do começo ao
  fim. A lista traz a célula, quem pediu e as pessoas citadas. Dois consertos: o painel
  deixa escrever endereço de até 300 letras, e o servidor recusava acima de 255; e a
  Central recebia um código no lugar do nome de quem saiu da célula antes de a
  multiplicação ser aprovada.

## Acertos depois da revisão

Três revisores leram a primeira entrega (até `e1df8706`) e deram GO. Estes cinco
acertos vieram depois:

- **SAIR** (`a68b8d51`). Os espaços repetidos passaram a ser juntados antes de comparar.
- **Uma conversa só por pessoa** (`dc264c00`). Concluir duas pendências da mesma pessoa
  ao mesmo tempo, ou concluir enquanto chegava a primeira mensagem dela, abria duas
  conversas, e a fila deixava de aceitar as mensagens dela. Concluir e anotar agora usam
  a mesma trava por telefone de quem recebe mensagem.
- **Nome que o líder não veria** (`4916a3c5`). Em `nomes_citados`, cada um só lê o nome
  de quem já vê em Contatos: a Central, a igreja toda; o líder, a célula dele e as
  conversas que são dele. Citar alguém de fora da célula continua permitido, porque a
  multiplicação precisa disso.
- **Código inválido num pedido guardado** (`c6a0be15`). Fica sem aquele nome, em vez de
  derrubar a lista inteira.
- **Nova senha** (`da82c121`). Se o banco falha, ou o Clerk responde algo que não é JSON,
  depois de a resposta já ter saído, o erro para na própria tarefa e o registro diz só o
  tipo dele. Antes subia até o servidor, que fechava a conexão e derrubava outro pedido
  que estivesse nela.

A revisão do papel da Sarah leu esses cinco (até `fa3f6655`) e deu GO. Mais dois, de uma
linha cada, entraram depois:

- **Registro dos processos** (`9da4ffe8`). O endereço das chamadas a outros serviços não
  vai mais para o registro do servidor, da fila, do cron e do envio em massa.
- **SAIR em linhas diferentes** (`607d01df`). "Não" numa linha e "Quero receber
  mensagens" na outra não marca a pessoa.

## Para o painel usar

O painel no ar (`42b1a0d9`) ignora tudo isto e continua funcionando.

**Concluir:** `POST /work-queue/{itemId}/action`

```json
{"action": "resolve", "mensagem": "Liguei e combinamos uma visita."}
```

Resposta 200: `{"status": "resolvido", "itemId": "…", "responsavelId": "…"}`
(`responsavelId` pode ser `null`). `mensagem` vai de 1 a 500 caracteres. Recusas:

| Código | `detail` |
|---|---|
| 422 | "Escreva em poucas palavras o que foi feito." Acima de 500, o 422 padrão |
| 403 | "Só quem está com a pendência, o pastor ou o administrador pode concluir. Assuma primeiro." |
| 403 | "Você não pode resolver itens deste tipo" |
| 404 | "Item não encontrado" |
| 409 | Já concluída: objeto com `status: "resolvido"` |
| 409 | "Outra alteração estava em andamento. Tente de novo." |

**Campos novos, todos opcionais:**

| Rota | Campo |
|---|---|
| `GET /work-queue` e `GET /work-queue/snapshot`, em cada item | `pessoaNome`: texto ou `null` |
| `GET /dashboard/overview` | `relatoriosPendentes`: número |
| `GET /cell-requests`, em cada item, e `GET /cell-requests/{id}` | `celula_nome` e `solicitante_nome`: texto ou `null` |
| as mesmas duas | `nomes_citados`: objeto `{id: nome}`, vazio se não há nome a mostrar |

- `nomes_citados` tem o nome dos ids que aparecem em `payload_proposto`: pessoas e
  célula de destino. Para o líder, faltam as pessoas que ele não vê em Contatos, como
  quem já saiu da célula dele. Sem o nome, mostre um texto neutro, nunca o id:
  `nomes_citados?.[id] ?? "Nome não disponível"`.
- Na criação e nas respostas de aprovar, recusar, devolver, reenviar e cancelar, os três
  campos vêm `null`. Depois de decidir, recarregue a lista.
- Líder de célula recebe em `relatoriosPendentes` só o das células ativas dele.
- `assign` feito por pastor ou administrador responde 200 mesmo com o responsável atual
  ativo. Para os outros continua 409.

**Busca:** `GET /conhecimento/busca?q=` (até 200 letras). Até 20 itens, um por
documento, ou `[]`:

```json
[{"titulo": "…", "versao_id": "…", "secao": "Parágrafo 2", "trecho": "…", "ordem": 2}]
```

Sem nenhuma palavra em `q`: 422 "Escreva uma palavra para buscar.".

## E-mails: antes de abrir a lista curta

Precisa estar preenchido no servidor (só os nomes):

- **O que liga o envio:** `BREVO_SEND_MODE` (`canary`), `BREVO_CANARY_RECIPIENTS`
  (e-mails separados por vírgula) e `BREVO_API_KEY`. Sem elas o servidor sobe, mas
  nenhum e-mail sai. Uma entrada vazia ou inválida na lista bloqueia todos.
- **Têm padrão no código:** `BREVO_FROM_EMAIL` (precisa ser um remetente verificado no
  Brevo), `BREVO_FROM_NAME`, `BREVO_API_URL`, `PASSWORD_RESET_TTL_MINUTES` (30) e
  `RATE_LIMIT_*`. Linha vazia no arquivo apaga o padrão: ou tem valor, ou não existe.
- **O servidor já exige para subir em produção:** `FRONTEND_URL` (de onde saem os
  links), `APP_BASE_URL`, `SESSION_JWT_SECRET` (assina os links), `CLERK_SECRET_KEY` e
  `REDIS_URL`, que o `docker-compose.yml` define.
- `ALLOW_REAL_SENDS` não participa.

| | Convite | Nova senha |
|---|---|---|
| Link | `{FRONTEND_URL}/ativar/{token}` | `{FRONTEND_URL}/redefinir-senha/{token}` |
| Prazo | 7 dias, fixo no código; o e-mail não diz | `PASSWORD_RESET_TTL_MINUTES`; o e-mail diz |
| Usado de novo | 409 "Este convite já foi ativado. Faça login normalmente." | 400 "Link inválido ou expirado. Peça um novo." |
| Vencido | 400 "Convite inválido ou expirado. Peça um novo." | o mesmo 400 |

- Os dois caminhos existem no painel no ar. Reenviar não cancela o link anterior.
- `emailEnviado` vem `true` na lista e `false` fora dela, sem o Brevo ser chamado, nas
  cinco rotas de convite: `POST /team/invite`, `POST /team/{id}/resend`,
  `POST /admin/igrejas`, `POST /admin/igrejas/{id}/admins` e
  `POST /admin/igrejas/{id}/admins/{user_id}/reenviar`. Fora da lista, o acesso fica
  criado e dá para reenviar quando a pessoa entrar nela.
- `POST /auth/forgot-password` responde sempre 200 `{"status": "ok"}`.

## Decisões

- **Concluir trava a conversa e a pessoa antes da pendência.** É a mesma ordem de quem
  recebe mensagem e de quem arquiva a pessoa. Na ordem contrária, as duas ações se
  travavam e uma era desfeita. Se ainda não há conversa, trava antes o telefone e
  procura de novo. Quem já tem conversa não paga essa trava.
- **A anotação não muda a conversa.** Quem concluiu não vira dono, e o robô não é
  pausado. A pessoa não recebe nada, e a IA não lê esse texto. Pendência sem pessoa
  guarda o texto nela mesma.
- **Conexão com célula tem dois avisos de atraso**, o da pendência e o da consolidação.
  Concluir a pendência fecha os dois.
- **Busca sem índice**, que exigiria migration. Neste computador: 30 documentos de 5 mil
  letras em cerca de 0,03 s; 100 de 100 mil, em cerca de 1,2 s. Todas as palavras
  importantes precisam aparecer. Plural comum funciona ("cultos" acha "culto");
  irregular não ("casais" não acha "casal").
- **Os nomes ficam fora de `payload_proposto`**, porque o painel devolve esse campo
  igual ao reenviar, e o servidor recusa chave desconhecida.

## Pendente / próximo passo

- PR e deploy com as chaves fechadas. Dois commits mexem em `routers/auth.py`, `6c79b3b4`
  e `da82c121`, e a revisão do papel da Sarah já leu os dois.
- **Para a rodada seguinte:** duas leituras de texto da conversa a simplificar, e o caso do
  telefone trocado no mesmo instante em que alguém conclui a pendência.
- **No primeiro deploy**, os "Escalonamento SLA" antigos cuja pendência já acabou fecham
  sozinhos na próxima passada do motor de atraso.
- **Conversas em dobro que já existam em produção** continuam travando as mensagens da
  pessoa: o acerto só impede novas. Falta uma contagem, só de leitura.
- **SAIR que marca sem querer.** "Quero sair da lista do acampamento", "não me envie nada
  hoje, estou viajando" e "como faço para descadastrar meu filho do kids?" marcam a
  pessoa. Resolver antes de abrir o WhatsApp para todos.
- **Horário de culto sem ninguém pedir.** "Hoje não posso, tem culto" e "obrigado pelos
  horários dos cultos" recebem o horário. Sem dano.
- **Painel:** botão de concluir e uso dos campos acima. "Relatórios pendentes" do Hoje
  continua em zero até a tela ler `relatoriosPendentes`: hoje ela conta itens da fila
  que ninguém cria. Em `ChurchPage.tsx` (linhas 854 e 940 do painel no ar), o console
  diz "Convite enviado." mesmo com `emailEnviado` falso.
- **SAIR que ainda se perde.** Número com duas fichas ativas: a fila recusa a mensagem
  inteira e ninguém é marcado. "Pare", "stop" e "me tira da lista" não são reconhecidos
  (B15). Quem escreve por código interno do WhatsApp (`@lid`) marca só a ficha criada
  com esse código.
- **Pedido devolvido trava o líder seguinte.** Se a Central devolve um pedido e depois
  troca o líder da célula, o novo recebe 409 por um pedido que não aparece na lista
  dele. O servidor deixa a Central recusar o devolvido, e aí destrava, mas a tela dela
  só lista os que aguardam. Falta decidir quem fecha o pedido do líder antigo.
- **Refazer pela tela.** "Reenviar" manda a mesma proposta; o líder não consegue
  corrigir. O servidor já aceita a proposta corrigida.
- **Conectar à célula.** Só o vínculo feito pela ficha da pessoa fecha a pendência
  sozinho. Pela tela da célula ou pela etapa da consolidação, agora dá para concluir à
  mão.
- **Só a produção confirma:** o aceite do Brevo ao remetente, a chegada na caixa de
  entrada, o SAIR vindo de um WhatsApp real, o tempo da busca no banco de verdade e o
  gatilho que cria a fonovisita, que não está neste ramo (o teste cria um igual).

## Verificação

- Suíte sem banco, com o Redis em Docker: 6.619 passaram, nenhum pulado, nenhuma falha.
- Suíte com PostgreSQL 17 descartável: 931 passaram, nenhum pulado, nenhuma falha.
- Ruff do projeto: os mesmos 6 avisos antigos da base, nenhum novo.
- Cada conserto foi desfeito sozinho, e algum teste caiu em todos.
- Cada parte sai sozinha com `git revert`, sem conflito, e o resto continua passando.
  O acerto dela sai antes: na fila, `dc264c00`; nos e-mails, `da82c121`; nos pedidos,
  `c6a0be15` e depois `4916a3c5`. Para tirar o `a68b8d51`, tire antes o `607d01df`.
- Nenhuma mensagem ou e-mail real, nenhum acesso a produção.
