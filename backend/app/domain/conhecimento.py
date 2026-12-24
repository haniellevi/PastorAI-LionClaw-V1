"""Quem pode o quê em Conhecimento oficial. Decisões do dono, cada uma num ponto só.

05/12/2026: cuidam da área o administrador e o pastor responsável pelo setor.
23/12/2026:
- só o administrador publica e retira, por enquanto (PUBLICADORES);
- o administrador lê qualquer versão da própria igreja (LEITURA_SQL, em
  services/conhecimento.py);
- "membros" é quem o sistema conta como membro (TIPOS_PESSOA_MEMBRO);
- só o administrador define o pastor responsável (services/responsabilidades.py).
O público nasce vazio e é escolhido em cada versão.
"""
from typing import Final

PUBLICADORES: Final = frozenset({'admin'})
REVISORES: Final = frozenset({'admin', 'pastor'})
PUBLICO_ELABORACAO: Final[tuple[str, ...]] = ()
PUBLICO_VISITANTE: Final = 'institucional_publico'
# Mesma lista de BILLABLE_MEMBER_TYPES (services/billing.py); um teste acusa diferença.
TIPOS_PESSOA_MEMBRO: Final = ('membro', 'discipulo', 'lider', 'pastor')
RESPOSTA_SEM_EVIDENCIA: Final = (
    'Não há informação oficial suficiente para responder com segurança. '
    'Encaminhe a dúvida ao responsável da área.'
)
