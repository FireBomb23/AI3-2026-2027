# Registo · API02 (Autenticação com JWT)

Utilizadores de teste: `12345` / `Ana#2026ok` (`aluno`), `67890` / `Bruno#2026ok` (`aluno`), `rita.sousa` / `Rita#2026ok` (`servicos`).

## Antes de avançar

- **4.1 (Que cliente v1 deixa de funcionar):** todos os clientes v1 deixam de funcionar: o URL base mudou de `/v1` para `/v2`, as operações de sugestões exigem agora `Authorization: Bearer <token>`, e `POST /tokens` passou a ser necessário para autenticar.
- **4.2 (Cliente v1 envia `numeroAluno` no `POST /sugestoes`):** como `additionalProperties` não está bloqueado por omissão em OpenAPI 3.0, o contrato aceita o campo extra sem erro de schema, mas o servidor **ignora** `numeroAluno` do corpo e usa exclusivamente `req.utilizador.sub` vindo do JWT.
- **4.3 (Cache):** todas as respostas que dependem do utilizador autenticado (`/sugestoes`, `/sugestoes/{id}`, `/acompanhamentos`) levam `private, no-cache`; `POST /tokens` e respostas de erro (`401`, `403`, etc.) levam `no-store`; `/categorias` e `/estatisticas/*` mantêm `public` por serem iguais para todos.
- **Opções de `jwt.verify`:** `jwt.verify(token, SEGREDO, { algorithms: ['HS256'] })`. A opção `algorithms: ['HS256']` impede ataques de troca de algoritmo (incluindo `alg: "none"`), enquanto a assinatura HMAC e a expiração (`exp`) são verificadas por omissão.

## 28 · Verificação do servidor (`npm install`, `.env` a partir de `.env.exemplo`, `node --env-file=.env servidor.js`)

| # | Pedido | Código | `Cache-Control` / `WWW-Authenticate` | Resultado observado |
|---|---|---|---|---|
| T1 | `POST /v2/tokens` (Ana) | **200** | `no-store` | Devolve `{ token, tipo: "Bearer", expiraEm: 900 }` |
| T2 | `POST /v2/tokens` (palavra-passe errada) | **401** | `no-store` / sem `WWW-Authenticate` | `{"codigo":401,"mensagem":"Utilizador ou palavra-passe incorretos."}` |
| T3 | `POST /v2/tokens` (`"utilizador": "99999"`) | **401** | `no-store` / sem `WWW-Authenticate` | Corpo idêntico a T2 byte a byte (`bcrypt.compare` com hash fixo) |
| T4 | `POST /v2/tokens` (`"utilizador": 12345`) | **400** | `no-store` | `{"codigo":400,"mensagem":"Credenciais mal formadas.","detalhes":[...]}` |
| T5 | `POST /v2/tokens` (`{utilizador:`) | **400** | `no-store` | `{"codigo":400,"mensagem":"O corpo do pedido não é JSON válido."}` |
| T6 | `GET /v2/sugestoes` sem `Authorization` | **401** | `no-store` / `WWW-Authenticate: Bearer` | Rejeitado por falta de token |
| T7 | `GET /v2/sugestoes` (token da Ana) | **200** | `private, no-cache` | `total: 2`, apenas sugestões de `12345` |
| T8 | `GET /v2/sugestoes` (token da Rita) | **200** | `private, no-cache` | `total: 4`, todas as sugestões |
| T9 | T7 com 1 carácter do payload alterado | **401** | `no-store` / `WWW-Authenticate: Bearer error="invalid_token"` | Assinatura inválida |
| T10 | T7 com token expirado (`JWT_VALIDADE=10`) | **401** | `no-store` / `WWW-Authenticate: Bearer error="invalid_token"` | Claim `exp` ultrapassado |
| T11 | T7 com `{"alg":"none","typ":"JWT"}` e assinatura vazia | **401** | `no-store` / `WWW-Authenticate: Bearer error="invalid_token"` | Bloqueado por `algorithms: ['HS256']` |
| T12 | T7 após «Terminar sessão» no cliente | **200** | `private, no-cache` | O servidor aceita o token até expirar (stateless) |

## 30 · Construções utilizadas

| Construção | Onde foi utilizada | O que passou a ser exigido | O que continua a ser permitido |
|---|---|---|---|
| `securitySchemes` `http`/`bearer` | `components.securitySchemes.tokenJWT` | Esquema `Authorization: Bearer <token>` | O conteúdo interno do token não é validado pelo OpenAPI |
| `security` na raiz | Raiz do documento (`- tokenJWT: []`) | Todas as operações exigem token por omissão | Operações públicas podem redefinir com `security: []` |
| `security: []` | `/categorias`, `/estatisticas/*`, `/tokens` | Nada (isenta de autenticação) | Enviar ou omitir `Authorization` |
| `readOnly` em `numeroAluno` | `Sugestao` (removido de `SugestaoNova`) | Presente nas respostas do servidor | Omitido nos pedidos `POST`/`PUT` |
| resposta `401` + `WWW-Authenticate` | `NaoAutenticado` nas rotas protegidas | Cabeçalho `WWW-Authenticate` (`Bearer` ou `invalid_token`) | Respostas `401` de login (`CredenciaisInvalidas`) sem `WWW-Authenticate` |
| resposta `403` | `criarSugestao`, `substituirSugestao`, `retirarSugestao`, `registarAcompanhamento` | Papel específico (`aluno` ou `servicos`) | Devolver `404` quando um aluno acede a sugestão de outro aluno |
| `exigirToken` + `jwt.verify` | `autenticacao.js` | Assinatura válida, `HS256`, `exp` válido | Tokens válidos até expirarem, mesmo após logout no cliente |
| `Cache-Control: no-store` em `criarToken` | `POST /v2/tokens` | Nenhuma cache pode guardar o token | Guardar apenas em memória no cliente (variável do módulo) |

## 31 · Reflexão crítica

- **T12 (logout):** «Terminar sessão» no cliente apenas descartou a variável do módulo; o servidor não guarda estado de sessões. Para invalidar antes de `exp`, seria preciso manter uma lista de revogação (*denylist*) ou sessões no servidor, perdendo a natureza puramente autossuficiente (*stateless*) do JWT.
- **Validade (15 s vs 15 dias):** 15 s reduz a janela de abuso se um token for roubado, mas obriga a reautenticação constante; 15 dias é cómodo mas mantém um token comprometido válido durante duas semanas.
- **Variável do módulo vs `localStorage` vs cookie `HttpOnly`:** a variável do módulo perde-se ao recarregar a página, mas não é persistente nem lida facilmente após sair; `localStorage` persiste entre recarregamentos mas fica exposto a XSS; um cookie `HttpOnly` protege contra leitura por JavaScript (XSS), mas introduz exposição a **CSRF** se não for mitigado (`SameSite`).
- **`papel` no token vs consulta na BD:** pôr `papel` no token evita consultas por pedido, mas uma alteração de papel só produz efeito quando o token expirar; consultar na BD reflete a mudança imediatamente mas exige acesso a estado em cada pedido.
- **`HS256` em vários serviços:** todos os serviços que verificam o token precisam de partilhar o mesmo segredo simétrico (`JWT_SEGREDO`), aumentando a superfície de exposição; com algoritmos assimétricos (`RS256`/`ES256`), só o emissor guarda a chave privada e os restantes usam a chave pública.
- **Força bruta em `POST /tokens`:** o contrato OpenAPI não impõe limites de taxa; tem de ser aplicado no servidor (ou proxy) com *rate limiting*, devolvendo **`429 Too Many Requests`**.
- **HTTP sem HTTPS:** um token `Bearer` viaja em texto limpo e pode ser intercetado e reutilizado por qualquer atacante na rede até expirar; HTTPS é obrigatório em produção.
- **Garantias:** o **contrato** documenta o acordo; o **servidor** impõe autenticação/autorização em execução; os **testes** provam que a implementação cumpre o contrato nos cenários verificados.
