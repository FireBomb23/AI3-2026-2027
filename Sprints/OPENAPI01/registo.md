# Registo · API01 (Especificação OpenAPI 3.0.3)

## 4.1 · Operações (seguro e idempotente)

| # | Método | URL | `operationId` | Seguro? | Idempotente? |
|---|---|---|---|---|---|
| 1 | `GET` | `/sugestoes` | `listarSugestoes` | Sim | Sim |
| 2 | `POST` | `/sugestoes` | `criarSugestao` | Não | Não |
| 3 | `GET` | `/sugestoes/{id}` | `obterSugestao` | Sim | Sim |
| 4 | `PUT` | `/sugestoes/{id}` | `substituirSugestao` | Não | Sim |
| 5 | `DELETE` | `/sugestoes/{id}` | `retirarSugestao` | Não | Sim |
| 6 | `GET` | `/sugestoes/{id}/acompanhamentos` | `listarAcompanhamentos` | Sim | Sim |
| 7 | `POST` | `/sugestoes/{id}/acompanhamentos` | `registarAcompanhamento` | Não | Não |
| 8 | `GET` | `/estatisticas/resolucao` | `obterEstatisticasResolucao` | Sim | Sim |
| 9 | `GET` | `/estatisticas/categorias` | `obterEstatisticasCategorias` | Sim | Sim |
| 10 | `GET` | `/categorias` | `listarCategorias` | Sim | Sim |

Existem **6 URLs distintos** para as 10 operações.

## 4.2 · Schemas (`allOf` e `readOnly`)

- `Sugestao` estende `SugestaoNova` com **`allOf`** (e não `oneOf`, porque `Sugestao` tem de cumprir *ambos* os subesquemas em simultâneo).
- O `required` das propriedades novas (`id`, `estado`, `dataCriacao`, `dataAtualizacao`, `dataResolucao`) fica no **segundo subesquema** dentro do `allOf`.
- Como essas propriedades têm **`readOnly: true`**, são exigidas nas **respostas** mas não nos **pedidos** (`POST`/`PUT`).
- `tempoMedioResolucaoDias` usa `type: number`, `minimum: 0`, `nullable: true` (em OpenAPI 3.0 não existe `type: null`).

## 4.3 · Cache e pedidos condicionais

- `max-age=3600` nas estatísticas é coerente com o recálculo horário porque permite reutilizar uma cópia até 1 hora (3600 s) sem contactar o servidor.
- `no-cache` em `/sugestoes/{id}` **permite guardar** a cópia, mas obriga a **revalidar** com o servidor usando **`If-None-Match: <ETag>`**; se nada mudou, o servidor responde **`304 Not Modified`** sem corpo.
- `no-store` (em `201`, `204` e erros) proíbe guardar a resposta em qualquer cache.
- `If-Match` é obrigatório no `PUT /sugestoes/{id}` para garantir concorrência otimista: se a sugestão mudou entretanto, o servidor responde **`412 Precondition Failed`**.

## 4.4 · Construções utilizadas

| Construção | Onde foi usada | O que ficou a ser exigido | O que continua a ser permitido |
|---|---|---|---|
| parâmetro `in: path` | `/sugestoes/{id}` (`IdSugestao`) | `id` inteiro ≥ 1 obrigatório no URL | Qualquer inteiro ≥ 1 |
| parâmetro `in: query` | `listarSugestoes` (`estado`, `pagina`, …) | Se enviado, cumpre o tipo/enum/intervalo | Omitir parâmetros opcionais |
| `requestBody` + `$ref` | `criarSugestao` (`SugestaoNova`) | Corpo JSON obrigatório com campos válidos | Qualquer texto dentro dos limites |
| `allOf` + `readOnly` | `Sugestao` e `Acompanhamento` | Campos de servidor obrigatórios nas respostas | Omitir esses campos nos pedidos |
| `nullable` | `dataResolucao` e `tempoMedioResolucaoDias` | Valor do tipo declarado ou `null` | `null` antes da resolução |
| resposta `201` + `Location` | `criarSugestao` | Cabeçalho `Location` + corpo `Sugestao` | Qualquer URL válido do recurso |
| `Cache-Control` | `listarCategorias` (`public, max-age=86400`) | Valor exato do `enum` | Reutilização pública por 24 h |
| `ETag` + `If-Match` | `obterSugestao` e `substituirSugestao` | `If-Match` obrigatório no `PUT` | `If-None-Match` opcional no `GET` |

## 4.5 · Reflexão crítica

- **Transições de estado em texto (`409`):** não chegam para validação automática em ferramentas OpenAPI; servem de documentação para quem implementa cliente e servidor, tendo a regra de ser imposta no código do servidor.
- **Visibilidade de `numeroAluno`:** é um problema de privacidade/autorização que o contrato base (sem autenticação) não consegue exprimir.
- **Evolução `v1` → `v2`:** adicionar um campo obrigatório a `SugestaoNova` (pedido) quebra clientes existentes e obriga a `v2`; adicionar apenas a `Sugestao` (resposta) tende a ser compatível se clientes ignorarem campos novos.
- **YAML vs JSON:** YAML é apenas o formato de escrita da especificação OpenAPI; a API em execução transporta JSON nos corpos HTTP.
