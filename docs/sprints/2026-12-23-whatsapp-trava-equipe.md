# WhatsApp só para a equipe interna: trava por pessoa — 2026-12-23

**Branch:** `haniellevi/igreja12-whatsapp-equipe-interna` · **Base:** `635a05f9` ·
**Commit:** o que inclui este arquivo · **Deploy:** não. Só código e testes
locais, com dados inventados e provedores simulados. Sem migration.

## O que foi feito

- **Lista da equipe.** `WHATSAPP_EQUIPE_TELEFONES` (`config.py`). Cada celular com
  os 13 algarismos (55 + DDD + 9 + número). Vazia, ausente ou com qualquer entrada
  diferente disso, ninguém recebe. Um erro na lista não derruba o serviço; a fila
  avisa na partida, só com contagem.
- **Duas conferências, igreja e telefone juntos.** Na entrada
  (`queue_worker.run_agent_for_message`) e de novo em toda saída de
  `services/evolution.py`: robô, painel, transmissão, agenda, SLA e cobrança.
  Saída sem igreja informada é bloqueada.
- **Um telefone, uma pessoa.** No número de quem escreve, `phone.exact_br_phone`
  aceita com e sem 55 e com e sem o nono dígito, e nunca junta fixo e celular.
  Código interno do WhatsApp (`@lid`) e número de outro país ficam sem resposta.
- **Consentimento.** Antes do aceite só sai o termo, também para líder. "Ok",
  "sim" e "aceito" só valem se o termo da versão atual já tinha saído para aquela
  pessoa e era a última pergunta feita a ela. Pergunta e recusa ("Aceito?",
  "ok 👎") não são aceite.
- **Mensagem atrasada.** Mais de 10 minutos, sem data ou com data inválida: fica
  no painel, sem resposta. SAIR e pedido de falar com uma pessoa continuam
  registrados mesmo atrasados.
- **Anotação interna fora da IA (B17).** `POST /work-queue/{id}/message` grava a
  anotação como saída humana, e ela entrava no histórico que vai para o modelo.
  `runtime._sent_to_person` agora só deixa passar o que a pessoa recebeu.
- **Erro inesperado da IA não para a fila.** A sessão que falhou é fechada antes de
  isolar a mensagem. Antes, a fila esperava por uma trava que ela mesma segurava.
- **"Boleto" não cala mais ninguém.** O robô deixou de gravar `sem_interesse`
  sozinho, que também tirava a pessoa da Jornada. Quem já estava marcado continua.
- **Reativar ficha não repete telefone.** Responde 409 se outra ficha ativa da
  igreja já usa o número, mesmo escrito de outro jeito. Com duas fichas ativas, a
  fila recusava as mensagens daquele número, inclusive o SAIR.

## Decisões

- **A prova de que o termo saiu** é um evento em `agent_conversation_logs`,
  gravado na mesma transação que confirma a resposta. Evita migration.
- **"Aceito" sem essa prova não vale.** Quem já viu algum termo nesta conversa
  recebe o termo de novo (a conexão caiu depois do envio, a igreja escreveu pelo
  celular ou a versão mudou). Quem nunca viu fica em silêncio e recebe o termo na
  próxima mensagem que não seja um aceite.
- **10 minutos** cobre as novas tentativas de envio (cerca de 4 min 20 s) e ainda
  é curto o bastante para a resposta fazer sentido. Folga de 2 minutos para
  relógio adiantado.
- **A lista vale para as duas igrejas** se um dia houver duas no piloto.
- **Lista vazia significa ninguém.** Abrir para todos exige outra mudança de
  código, de propósito.

## Pendente / próximo passo

- PR, deploy com os envios fechados e, em passo separado, a abertura só na fila. A
  revisão independente já foi feita, e as falhas que ela achou estão corrigidas.
- A trava só vale no processo que rodar este código. Em qualquer um que ficar com
  imagem anterior, mantenha os envios fechados.
- Antes de abrir a transmissão: ela confere `pessoas.consentimento`, que o banco
  liga na primeira mensagem, e não o termo aceito. E o SAIR de quem estava fora
  da lista ficou só guardado como mensagem, sem virar saída.
- Transmissão, agenda, SLA e cobrança não gravam em `messages`. Um "sim" a um
  desses avisos, logo depois do termo, contaria como aceite. Todos vêm desligados
  por padrão.
- Fichas que já estejam repetidas (duas ativas com o mesmo número) continuam com as
  mensagens recusadas, inclusive o SAIR. Este código não as corrige.
- Só a produção confirma: se o WhatsApp da equipe chega como telefone ou só como
  código interno, a hora das mensagens e a entrega nos números com nono dígito.

## Verificação

- `./test-local.sh backend`: 6.272 passaram, 27 pulados (Redis em Docker),
  nenhuma falha.
- Testes com PostgreSQL 17 descartável e RLS: 589 passaram, nenhuma falha.
- 60 quebras propositais na primeira versão da trava, uma por vez: todas acusadas
  por algum teste. Cada correção da revisão tem um teste que falha sem ela.
- Nenhuma mensagem real, nenhum acesso a produção.
