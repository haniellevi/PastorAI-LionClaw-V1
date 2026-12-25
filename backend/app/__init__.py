"""PastorAI backend application package."""

import logging

# O registro não guarda o endereço das chamadas a outros serviços: pode levar dado de
# pessoa. Fica aqui porque todo processo carrega este arquivo antes dos outros.
logging.getLogger("httpx").setLevel(logging.WARNING)
