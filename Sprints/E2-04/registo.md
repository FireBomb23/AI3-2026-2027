# Registo · Reporta (PWA de Gestão de Ocorrências)

**Sprint:** E2-02 · Servidor: API, deteção de duplicados e idempotência  
**Repositório / Issue:** [#17](https://github.com/cunhaestgv/AI3-2026-2027/issues/17)

---

## 1 · Justificação dos Raios das Categorias (`GET /v1/categorias`)

O grupo optou por manter os raios de referência definidos no contrato e no enunciado, por se adequarem com rigor à realidade física e à dispersão típica do GPS em dispositivos móveis:

| Categoria | Raio | Justificação |
|---|---|---|
| `buraco` | 15 m | Um buraco no pavimento é pontual. 15 metros cobrem a largura típica de uma via com passeios e a incerteza do GPS móvel em céu aberto, sem fundir indevidamente dois buracos distintos na mesma rua. |
| `semaforo` | 40 m | Um cruzamento ou entroncamento com semáforos tem postes em vários cantos a distâncias de 20 a 35 metros entre si. 40 metros garantem que qualquer poste do mesmo cruzamento funde na mesma ocorrência. |
| `iluminacao` | 20 m | A distância padrão entre postes consecutivos de iluminação pública urbana é de cerca de 25 a 30 metros. Um raio de 20 m isola cada poste individual, prevenindo a fusão errónea de candeeiros vizinhos. |
| `sinalizacao` | 20 m | Acomoda a dispersão de aproximação ao sinal de trânsito e assegura que sinais verticais próximos não sejam fundidos se pertencerem a sentidos opostos. |
| `outro` | 10 m | Sendo uma categoria genérica sem topologia pré-definida, exige maior proximidade física para evitar falsos positivos de fusão. |

---

## 2 · Antes de avançar (Etapa 4.2)

### (a) Porque não pode haver nenhum `await` entre a chamada a `procurarSemelhantes()` e a escrita da ocorrência / reforço?

O Node.js executa JavaScript num modelo cooperativo *single-threaded* assente no *event loop*. Uma sequência síncrona de instruções (procurar no `Map` em memória, avaliar semelhança e escrever a nova ocorrência ou atualizar o contador) é atómica: nenhum outro pedido HTTP pode intercalar a sua execução durante esse bloco de código.  
Se existisse um `await` entre a leitura/procura e a gravação (por exemplo, aguardando um temporizador ou uma operação assíncrona desnecessária), o controlo seria devolvido ao *event loop*. Nesse intervalo, um segundo pedido de outro cidadão com localização próxima poderia ser processado, não encontrando ainda a ocorrência no `Map`, o que resultaria na criação de duas ocorrências duplicadas para o mesmo problema (condição de corrida / *race condition*).

### (b) Por que razão a resposta guardada para idempotência (`Idempotency-Key`) só deve ser registada após o pedido ter sucesso (2xx) e ser guardada durante 24 horas por cidadão?

1. **Apenas em 2xx (sucesso):** Se registássemos a chave antes de executar ou em respostas de erro transitório (como `503 Service Unavailable`, quebra de rede com `SIMULAR_PERDA_RESPOSTA=1` ou falha de infraestrutura), qualquer repetição legítima da PWA (via *backoff* ou sincronização de saída) ficaria condenada a receber perpetuamente o erro gravado ou um conflito indevido, sem que a ocorrência tivesse alguma vez sido criada. Guardar exclusivamente após sucesso garante que a repetição reproduz o resultado da operação que efetivamente se concretizou.
2. **24 horas por cidadão:** O ciclo de vida da fila de pendentes em dispositivos móveis cobre períodos razoáveis em que o utilizador está offline (viagens, zonas sem cobertura, noite). Guardar a chave por 24 horas oferece janela suficiente para descarregar a fila sem risco de duplicados, limitando em simultâneo a memória consumida pelo servidor, que liberta os registos obsoletos.

### (c) Como é assegurada a consistência dos dados com estruturas em memória e persistência em ficheiro JSON sem SGBD?

O estado autoritativo reside em estruturas nativas em memória (`Map` de ocorrências e `Map` de fotografias), acessíveis em tempo constante $O(1)$ por identificador. Após qualquer mutação de estado (criação de nova ocorrência, reforço de contadores, ou mudança de estado administrativo via `PATCH`), o servidor invoca sincronamente `fs.writeFileSync` para serializar o estado completo num ficheiro `dados.json`.  
No arranque, a função `carregarDados()` verifica a existência de `dados.json` e repõe as estruturas e o cursor `contadorVersao`. Desta forma, o servidor recupera o estado exato após qualquer reinício sem recorrer a bases de dados externas nem dependências adicionais além do `express`.

---

## 3 · Evidências dos Critérios de Aceitação (Comandos `curl` e Respostas)

O servidor foi executado com:
```bash
node --env-file=.env servidor.js
```

### Critério 1 · Nenhuma rota de `/v1` responde 501; respostas seguem `reporta.openapi.yaml` e 404 em rotas inexistentes

**Comando:**
```bash
curl -i http://localhost:3000/v1/rota-inexistente
```
**Resposta:**
```http
HTTP/1.1 404 Not Found
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"Recurso não encontrado: GET /v1/rota-inexistente","codigo":"NAO_ENCONTRADO"}
```

---

### Critério 2 · `GET /v1/categorias` devolve as 5 categorias com os raios e `Cache-Control` público

**Comando:**
```bash
curl -i http://localhost:3000/v1/categorias
```
**Resposta:**
```http
HTTP/1.1 200 OK
Cache-Control: public, max-age=86400
Content-Type: application/json; charset=utf-8

[
  {"codigo":"buraco","nome":"Buraco na via","exemplos":"buraco, abatimento do pavimento, tampa de esgoto solta","raio":15},
  {"codigo":"semaforo","nome":"Semáforo avariado","exemplos":"semáforo apagado, intermitente ou fora de tempo","raio":40},
  {"codigo":"iluminacao","nome":"Iluminação pública","exemplos":"candeeiro apagado ou intermitente","raio":20},
  {"codigo":"sinalizacao","nome":"Sinalização de trânsito","exemplos":"sinal caído, rodado ou ilegível","raio":20},
  {"codigo":"outro","nome":"Outro problema","exemplos":"qualquer outro problema na via pública","raio":10}
]
```

---

### Critério 3 · Dois cidadãos diferentes a comunicar um buraco a menos de 15 m: 1º recebe 201 e 2º recebe 200 `reforcada` com `comunicacoes = 2`

**1. Cidadão A cria buraco:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -H "Idempotency-Key: c1111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Buraco profundo junto ao passeio em frente ao n 24","localizacao":{"lat":40.65700,"lng":-7.91400,"precisao":5}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Location: /v1/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{
  "resultado": "criada",
  "ocorrencia": {
    "id": "a9171a8f-ada6-4596-86ed-a8a791a1ea5a",
    "categoria": "buraco",
    "descricao": "Buraco profundo junto ao passeio em frente ao n 24",
    "localizacao": {"lat":40.657,"lng":-7.914,"precisao":5},
    "temFotografia": false,
    "estado": "aberta",
    "comunicacoes": 1,
    "criadaEm": "2026-11-26T14:59:40.468Z",
    "atualizadaEm": "2026-11-26T14:59:40.468Z",
    "versao": 1
  }
}
```

**2. Cidadão B comunica buraco a ~9 m de distância (lat 40.65708):**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 22222222-2222-4222-8222-222222222222" \
  -d '{"categoria":"buraco","descricao":"Buraco na estrada visto por outro cidadao","localizacao":{"lat":40.65708,"lng":-7.91400,"precisao":4}}'
```
**Resposta:**
```http
HTTP/1.1 200 OK
Location: /v1/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{
  "resultado": "reforcada",
  "ocorrencia": {
    "id": "a9171a8f-ada6-4596-86ed-a8a791a1ea5a",
    "categoria": "buraco",
    "descricao": "Buraco profundo junto ao passeio em frente ao n 24",
    "localizacao": {"lat":40.657,"lng":-7.914,"precisao":5},
    "temFotografia": false,
    "estado": "aberta",
    "comunicacoes": 2,
    "criadaEm": "2026-11-26T14:59:40.468Z",
    "atualizadaEm": "2026-11-26T14:59:40.610Z",
    "versao": 2
  }
}
```

---

### Critério 4 · O mesmo cidadão a repetir a comunicação recebe 200 `ja-comunicada` e o contador não sobe

**Comando (Cidadão A repete comunicação para o mesmo buraco):**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Buraco comunicado novamente pelo cidadao A","localizacao":{"lat":40.65704,"lng":-7.91400}}'
```
**Resposta:**
```http
HTTP/1.1 200 OK
Location: /v1/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{
  "resultado": "ja-comunicada",
  "ocorrencia": {
    "id": "a9171a8f-ada6-4596-86ed-a8a791a1ea5a",
    "categoria": "buraco",
    "descricao": "Buraco profundo junto ao passeio em frente ao n 24",
    "localizacao": {"lat":40.657,"lng":-7.914,"precisao":5},
    "temFotografia": false,
    "estado": "aberta",
    "comunicacoes": 2,
    "criadaEm": "2026-11-26T14:59:40.468Z",
    "atualizadaEm": "2026-11-26T14:59:40.610Z",
    "versao": 2
  }
}
```

---

### Critério 5 · Categoria diferente, distância acima do raio ou ocorrência resolvida dão origem a ocorrência nova (201)

**1. Categoria diferente (`iluminacao`) no mesmo local:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 33333333-3333-4333-8333-333333333333" \
  -d '{"categoria":"iluminacao","descricao":"Poste de iluminacao sem lampada no mesmo local","localizacao":{"lat":40.65700,"lng":-7.91400}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Location: /v1/ocorrencias/5f48de6a-5c50-4339-b0f9-2765ff9d6992
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":"5f48de6a-5c50-4339-b0f9-2765ff9d6992","categoria":"iluminacao","comunicacoes":1,...}}
```

**2. Mesma categoria (`buraco`) mas a > 15 m (lat 40.65730 -> ~33 m):**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 33333333-3333-4333-8333-333333333333" \
  -d '{"categoria":"buraco","descricao":"Outro buraco mais a frente a mais de 30 metros","localizacao":{"lat":40.65730,"lng":-7.91400}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Location: /v1/ocorrencias/05b8f168-ca5e-4e33-8a5c-7d40c4397f7d
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":"05b8f168-ca5e-4e33-8a5c-7d40c4397f7d","categoria":"buraco","comunicacoes":1,...}}
```

**3. Nova ocorrência no mesmo local onde a anterior já se encontra `resolvida`:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 33333333-3333-4333-8333-333333333333" \
  -d '{"categoria":"buraco","descricao":"Novo buraco no mesmo sitio apos conclusao da obra anterior","localizacao":{"lat":40.65700,"lng":-7.91400}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Location: /v1/ocorrencias/0e3019b3-a3e0-46a3-848f-b70cede93f4d
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":"0e3019b3-a3e0-46a3-848f-b70cede93f4d","categoria":"buraco","comunicacoes":1,...}}
```

---

### Critério 6 · Descrição com menos de 10 caracteres ou fotografia acima de 300 KB são recusadas com 400

**1. Descrição com menos de 10 caracteres:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Curto","localizacao":{"lat":40.657,"lng":-7.914}}'
```
**Resposta:**
```http
HTTP/1.1 400 Bad Request
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"A descrição deve ter entre 10 e 500 caracteres.","codigo":"PEDIDO_INVALIDO"}
```

**2. Fotografia acima de 300 KB:**
```bash
# Envio de payload com JPEG base64 superior a 300 KB
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Buraco com imagem demasiado grande","localizacao":{"lat":40.657,"lng":-7.914},"fotografia":"data:image/jpeg;base64,..."}'
```
**Resposta:**
```http
HTTP/1.1 400 Bad Request
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"A fotografia excede o limite máximo de 300 KB.","codigo":"PEDIDO_INVALIDO"}
```

---

### Critério 7 · Repetir POST com mesma `Idempotency-Key` e mesmo corpo devolve `Idempotent-Replayed: true`; corpo diferente devolve 409

**1. Repetição com a mesma chave e mesmo corpo:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -H "Idempotency-Key: c1111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Buraco profundo junto ao passeio em frente ao n 24","localizacao":{"lat":40.65700,"lng":-7.91400,"precisao":5}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Cache-Control: no-store
Idempotent-Replayed: true
Location: /v1/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a
Content-Type: application/json; charset=utf-8

{"resultado":"criada","ocorrencia":{"id":"a9171a8f-ada6-4596-86ed-a8a791a1ea5a","comunicacoes":1,...}}
```

**2. Mesma chave com corpo diferente:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" \
  -H "Idempotency-Key: c1111111-1111-4111-8111-111111111111" \
  -d '{"categoria":"buraco","descricao":"Outra descricao qualquer com corpo modificado","localizacao":{"lat":40.65700,"lng":-7.91400}}'
```
**Resposta:**
```http
HTTP/1.1 409 Conflict
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"Idempotency-Key já utilizada anteriormente com corpo diferente.","codigo":"CONFLITO_IDEMPOTENCIA"}
```

---

### Critério 8 · Com `SIMULAR_PERDA_RESPOSTA=1`, o 1º POST fica sem resposta e a repetição devolve o resultado sem duplicar

**Arranque com:**
```env
SIMULAR_PERDA_RESPOSTA=1
```

**1. 1º Envio (servidor executa, grava e fecha socket):**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 44444444-4444-4444-8444-444444444444" \
  -H "Idempotency-Key: 55555555-5555-4555-8555-555555555555" \
  -d '{"categoria":"semaforo","descricao":"Semáforo intermitente no cruzamento da avenida principal","localizacao":{"lat":40.658,"lng":-7.915,"precisao":5}}'
```
**Resultado no cliente:**
`curl: (52) Empty reply from server` (Ligação fechada pelo servidor antes de enviar resposta)

**2. Repetição com a mesma chave e mesmo corpo:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias \
  -H "Content-Type: application/json" \
  -H "X-Cidadao: 44444444-4444-4444-8444-444444444444" \
  -H "Idempotency-Key: 55555555-5555-4555-8555-555555555555" \
  -d '{"categoria":"semaforo","descricao":"Semáforo intermitente no cruzamento da avenida principal","localizacao":{"lat":40.658,"lng":-7.915,"precisao":5}}'
```
**Resposta:**
```http
HTTP/1.1 201 Created
Cache-Control: no-store
Idempotent-Replayed: true
Location: /v1/ocorrencias/0523ec33-b1d5-4573-90d0-fbda32ab95c8
Content-Type: application/json; charset=utf-8

{"resultado":"criada","ocorrencia":{"id":"0523ec33-b1d5-4573-90d0-fbda32ab95c8","categoria":"semaforo","comunicacoes":1,...}}
```
*Total de ocorrências criadas no servidor: 1 (sem duplicação).*

---

### Critério 9 · Com `SIMULAR_503` ativo, a resposta é 503 com `Retry-After: 2`

**Arranque com:**
```env
SIMULAR_503=1
```

**Comando:**
```bash
curl -i http://localhost:3000/v1/categorias
```
**Resposta:**
```http
HTTP/1.1 503 Service Unavailable
Retry-After: 2
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"Serviço temporariamente indisponível.","codigo":"SERVICO_INDISPONIVEL"}
```

---

### Critério 10 · `PATCH` admin para resolvida: surge em `alteracoes?desde=` do autor, não de outros, e reforço dá 410

**1. PATCH pelo administrador com `X-Admin-Token`:**
```bash
curl -i -X PATCH http://localhost:3000/v1/admin/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a \
  -H "Content-Type: application/json" \
  -H "X-Admin-Token: token-admin-reporta" \
  -d '{"estado":"resolvida"}'
```
**Resposta:**
```http
HTTP/1.1 200 OK
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"id":"a9171a8f-ada6-4596-86ed-a8a791a1ea5a","categoria":"buraco","estado":"resolvida","versao":5,...}
```

**2. Consulta de alterações pelo Cidadão A (`alteracoes?desde=0`):**
```bash
curl -i http://localhost:3000/v1/ocorrencias/alteracoes?desde=0 \
  -H "X-Cidadao: 11111111-1111-4111-8111-111111111111"
```
**Resposta:**
```http
HTTP/1.1 200 OK
Cache-Control: private, no-store
Content-Type: application/json; charset=utf-8

{"alteracoes":[{"id":"a9171a8f-ada6-4596-86ed-a8a791a1ea5a","estado":"resolvida","versao":5,...}],"cursor":5}
```
*(Aparece a ocorrência com estado resolvida).*

**3. Consulta de alterações pelo Cidadão C (`alteracoes?desde=0` - não comunicou o buraco):**
```bash
curl -i http://localhost:3000/v1/ocorrencias/alteracoes?desde=0 \
  -H "X-Cidadao: 33333333-3333-4333-8333-333333333333"
```
**Resposta:**
```http
HTTP/1.1 200 OK
Cache-Control: private, no-store
Content-Type: application/json; charset=utf-8

{"alteracoes":[{"id":"5f48de6a-5c50-4339-b0f9-2765ff9d6992",...},{"id":"05b8f168-ca5e-4e33-8a5c-7d40c4397f7d",...}],"cursor":5}
```
*(Não contém o buraco `a9171a8f...` do Cidadão A).*

**4. Reforço direto `POST /v1/ocorrencias/{id}/reforcos` na ocorrência resolvida:**
```bash
curl -i -X POST http://localhost:3000/v1/ocorrencias/a9171a8f-ada6-4596-86ed-a8a791a1ea5a/reforcos \
  -H "X-Cidadao: 33333333-3333-4333-8333-333333333333"
```
**Resposta:**
```http
HTTP/1.1 410 Gone
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"erro":"A ocorrência já se encontra resolvida e não pode ser reforçada.","codigo":"OCORRENCIA_RESOLVIDA"}
```

---

### Critério 11 · Sobrevivência a reinício via ficheiro JSON sem BD instalada (`express` única dependência)

1. Uma ocorrência criada gera registo imediato em `dados.json`.
2. O processo Node.js é terminado (`SIGINT` ou `kill`).
3. O servidor arranca novamente (`node --env-file=.env servidor.js`).
4. Um pedido `GET /v1/ocorrencias?bbox=-7.92,40.65,-7.90,40.67` devolve com sucesso a ocorrência persistida com todas as propriedades, o cursor `versao` e fotografias preservadas.
5. O `package.json` possui unicamente `"dependencies": { "express": "^4.21.2" }`.


---

# Sprint E2-03 · PWA Reporta offline-first, Sincronização e MongoDB

## 4 · Antes de avançar (Etapa 4.2 revista para MongoDB / Mongoose)

### (a) Porque deixa de existir a garantia síncrona ao migrar para MongoDB e como é garantida a atomicidade em `POST /v1/ocorrencias`, reforços e versões?

Com `mongoose`, todas as operações de leitura (`Ocorrencia.find(...)`) e escrita (`Ocorrencia.create(...)`, `Ocorrencia.updateOne(...)`) são assíncronas e usam `await`. Cada `await` devolve o controlo ao *event loop* do Node.js, permitindo que outro pedido concorrente entre entre a procura de semelhantes e a escrita da nova ocorrência, o que criaria duplicados.

Para resolver este problema:
1. **Serialização por categoria (`enfileirarPorCategoria`) em `POST /v1/ocorrencias`:** A secção `procurar -> decidir -> escrever` é encadeada numa fila de promessas indexada por `categoria`. Dois pedidos da mesma categoria nunca executam a procura e a escrita em simultâneo, mantendo a deteção de duplicados livre de condições de corrida sem bloquear categorias diferentes.
2. **Reforço atómico com `updateOne`:** Tanto no reforço direto (`POST /v1/ocorrencias/:id/reforcos`) como na fusão dentro de `POST /v1/ocorrencias`, a atualização usa uma única operação atómica `Ocorrencia.updateOne({ id, estado: { $ne: 'resolvida' }, cidadaos: { $ne: cidadao } }, { $inc: { comunicacoes: 1 }, $addToSet: { cidadaos: cidadao }, $set: { atualizadaEm } })`. O valor de `modifiedCount` decide de forma determinística entre `reforcada`, `ja-comunicada` e `410` (ou `404`), impedindo que dois reforços simultâneos do mesmo cidadão incrementem o contador duas vezes.
3. **Contador de versão atómico (`Contador`):** A atribuição de `versao` usa `Contador.findOneAndUpdate({ _id: 'versao' }, { $inc: { valor: 1 } }, { upsert: true, new: true })`, garantindo que duas alterações nunca recebem a mesma versão.
4. **Idempotência em `ChaveIdempotencia`:** A chave é gravada na coleção `ChaveIdempotencia` apenas após a operação ter sucesso, com índice único `{ cidadao: 1, chave: 1 }` e índice TTL de 24 horas (`expireAfterSeconds: 86400`). Se a escrita falhar com código `11000` (concorrência com a mesma chave), o servidor lê o registo existente e trata o pedido como repetição (`Idempotent-Replayed: true`) ou conflito (`409`).

---

## 5 · Sequência de escritas na fusão de uma pendente em `ocorrencias`

Quando uma pendente local é sincronizada e o servidor responde que foi fundida numa ocorrência já existente (ou criada), `confirmarPendente(idLocal, resultado, ocorrencia)` executa **três operações numa única transação `readwrite`** sobre as lojas `['pendentes', 'minhas', 'ocorrencias']`:
1. **`pendentes.delete(idLocal)`:** Remove a pendente da fila de saída para que não volte a ser enviada.
2. **`minhas.put({ idLocal, cidadao, ocorrenciaId: ocorrencia.id, resultado, ... })`:** Regista a ligação entre a comunicação do cidadão e o identificador autoritativo da ocorrência no servidor.
3. **`ocorrencias.put(ocorrencia)`:** Atualiza (ou cria) o documento da ocorrência com o novo contador `comunicacoes`, `estado` e `versao` devolvidos pelo servidor.

**Porque tem de ser uma única transação:** Se estas escritas fossem feitas em transações separadas e o browser ou o service worker fechasse a meio (por exemplo, após apagar de `pendentes` mas antes de gravar em `minhas`, ou após gravar `minhas` sem atualizar `ocorrencias`), o estado local ficaria inconsistente — a comunicação desapareceria da vista do cidadão ou mostraria um contador desatualizado. A transação única do IndexedDB garante atomicidade (*tudo ou nada* no evento `oncomplete`).

---

## 6 · Tabela de gatilhos de sincronização (Etapa 4.7)

| Cenário / Momento | Chrome (Background Sync) | Firefox (Plano B) | Quem sincroniza | Resultado no servidor |
|---|---|---|---|---|
| Nova pendente criada online | `registo.sync.register('sincronizar-reporta')` dispara `sync` | `postMessage({ tipo: 'sincronizar' })` | Service Worker (`sincronizacao.js`) | `POST /v1/ocorrencias` ou `/reforcos` (201/200) |
| Nova pendente criada offline → rede regressa (app aberta) | Evento `sync` (`sincronizar-reporta`) | Evento `online` na página chama `pedirSync()` | Service Worker (`sincronizacao.js`) | Pendentes enviadas por ordem de `idLocal` + `GET /alteracoes` |
| App fechada offline → rede regressa | Evento `sync` dispara em segundo plano sem abrir a página | Sincroniza ao voltar a abrir a app (`load`) | Service Worker | Pendentes chegam ao servidor no Chrome mesmo com separador fechado |
| Separador volta a ficar visível | Background Sync gere repetições | `visibilitychange` (`visible`) chama `pedirSync()` | Service Worker | Pull incremental atualiza estado local |
| Erro `503` ou falha de rede | Rejeição de `event.waitUntil` agenda retry nativo | `tempoDeEspera(falhas)` agenda `setTimeout` (~1 s, 2 s, 4 s… ±30 %) | Service Worker | Sem duplicados graças a `Idempotency-Key` |

---

## 7 · Evidências dos cenários no browser (Etapa 4.7, cenários a–i)

Os cenários foram executados contra o servidor ligado a MongoDB (`test_servidor.js` e `test_pwa.js` com Chromium headless e `MongoMemoryServer`):

- **(a) Instalação, Cache Storage e modo avião:** A cache `interface-v1` pré-carrega `/`, `/index.html`, `/estilos.css`, `/app.js`, `/bd.js`, `/formulario.js`, `/manifest.webmanifest` e os ícones. Nenhuma rota `/v1/` existe em Cache Storage. Em modo offline, a página abre normalmente a partir da cache ([cenario-a-offline.png](capturas/cenario-a-offline.png)).
- **(b) Comunicação offline com fotografia e localização:** A fotografia é comprimida em `<canvas>` para JPEG ≤ 300 KB (guardada como `Blob` em IndexedDB) e a ocorrência aparece de imediato em «As minhas comunicações» como `Por enviar (0 tentativas)` ([cenario-b-pendente.png](capturas/cenario-b-pendente.png)).
- **(c) Regresso da rede e sincronização:** Ao restabelecer a ligação, o Service Worker envia a pendente com `X-Cidadao` e `Idempotency-Key`, faz o pull em `/v1/ocorrencias/alteracoes` e atualiza a vista sem recarregar para `Criada — n.º ...` ([cenario-c-sincronizado.png](capturas/cenario-c-sincronizado.png)).
- **(d) Candidatas online («É esta» / «É outra»):** Outro cidadão na mesma zona vê o painel de candidatas com categoria, distância e comunicações ([cenario-d-candidatas.png](capturas/cenario-d-candidatas.png)). Ao escolher «É esta», cria uma pendente de reforço e a vista passa a `Juntada à n.º ... (2 comunicações)` ([cenario-d-juntada.png](capturas/cenario-d-juntada.png)).
- **(e) Fusão offline:** Um terceiro cidadão comunica o mesmo problema sem rede (`Por enviar`); ao voltar online, o servidor funde na ocorrência existente e a vista atualiza para `Juntada à n.º ... (3 comunicações)` ([cenario-e-fusao-offline.png](capturas/cenario-e-fusao-offline.png)).
- **(f) Atualização administrativa (`PATCH`):** Um `PATCH /v1/admin/ocorrencias/:id` para `resolvida` reflete-se na vista do cidadão como `Estado: Resolvida` após sincronização, sem recarregar a página ([cenario-f-resolvida.png](capturas/cenario-f-resolvida.png)).
- **(g) Reforço de ocorrência já resolvida (`410`):** Um reforço pendente para uma ocorrência entretanto resolvida recebe `410 Gone`, é marcado com erro sem bloquear a fila e apresenta o botão «Comunicar como nova» ([cenario-g-410.png](capturas/cenario-g-410.png)).
- **(h) e (i) `SIMULAR_503=3` e `SIMULAR_PERDA_RESPOSTA=1`:** As falhas transitórias não apagam a pendente; as repetições usam a mesma `Idempotency-Key`, devolvem `Idempotent-Replayed: true` após perda de resposta e criam a ocorrência uma única vez.


---

# Sprint E2-04 · Autenticação OAuth 2.0 com PKCE, Consolidação, Reflexão e Entrega

## 8 · Autenticação OAuth 2.0 com PKCE (Etapa 4.6)

### Fornecedor e configuração (`GitHub`)
1. Aceder a **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Preencher:
   - **Homepage URL:** `http://localhost:3000`
   - **Authorization callback URL:** `http://localhost:3000/v1/auth/github/retorno`
3. Copiar o **Client ID** e gerar um **Client Secret**.
4. Criar `servidor/.env` a partir de `servidor/.env.exemplo` e preencher:
   - `OAUTH_CLIENT_ID=<client-id-github>`
   - `OAUTH_CLIENT_SECRET=<client-secret-github>`
   - `OAUTH_URL_RETORNO=http://localhost:3000/v1/auth/github/retorno`
   - `SESSAO_SEGREDO=<segredo-aleatorio-seguro>`

### Fluxo Authorization Code com PKCE e ataques prevenidos
1. **Início (`GET /v1/auth/github/inicio`):** O servidor gera `state` e `code_verifier` aleatórios (`crypto.randomBytes(32)`), calcula `code_challenge = BASE64URL(SHA-256(code_verifier))`, guarda `state` e `code_verifier` num cookie temporário `reporta_pkce` (`HttpOnly; Secure; SameSite=Lax; Path=/v1/auth; Max-Age=600`) e redireciona (`302`) para o GitHub com `response_type=code`, `state`, `code_challenge` e `code_challenge_method=S256`.
2. **Retorno (`GET /v1/auth/github/retorno`):** O servidor valida `state` com comparação em tempo constante (`crypto.timingSafeEqual`) contra o cookie `reporta_pkce` e apaga sempre o cookie temporário. Se `state` faltar ou for diferente, responde `400` sem criar sessão. Se o utilizador recusar (`?error=access_denied`), redireciona para `/?auth_erro=access_denied` sem erro `500`.
3. **Troca no servidor (BFF):** O servidor envia `POST` ao endpoint de token do fornecedor com `code`, `client_secret` e `code_verifier`, lê o perfil (`id`, `nome`) e cria o cookie `sessao` (`HttpOnly; Secure; SameSite=Lax`) com um JWT assinado com `SESSAO_SEGREDO` contendo apenas `{ sub: "github:<id>", fornecedor, nome }` e expiração. O token do fornecedor nunca sai do servidor.
4. **Ataques evitados:**
   - **`state`** evita ataques **CSRF / Login Fixation** no endpoint de retorno (um atacante não consegue forçar a vítima a concluir um retorno com um código de outra sessão).
   - **`code_verifier` + `code_challenge` (PKCE S256)** evita a **interceção do authorization code**: mesmo que um atacante intercetasse o `code` no redirecionamento, não conseguiria trocá-lo por um token sem conhecer o `code_verifier` guardado no cookie `HttpOnly`.

### Regra de identidade nas pendentes (`X-Cidadao` vs Cookie de sessão)
Cada pendente guarda em IndexedDB a identidade com que foi criada (`tipoIdentidade: 'anonimo' | 'conta'`).
- **Pendentes anónimas** (criadas antes de entrar) são enviadas pelo Service Worker com `X-Cidadao: <uuid>` e `credentials: 'omit'`.
- **Pendentes de conta** (criadas com sessão ativa, mesmo offline graças à última sessão guardada em `meta`) são enviadas com `credentials: 'same-origin'` (enviando o cookie `HttpOnly` `sessao` e omitindo `X-Cidadao`).

**Justificação:** Enviar pendentes anónimas com `credentials: 'omit'` impede que a entrada posterior numa conta OAuth altere retroativamente a autoria de comunicações já gravadas na fila local (e evita conflitos com `Idempotency-Key` caso uma primeira tentativa já tivesse sido enviada como UUID anónimo antes de entrar).

### Evidências dos testes da 4.6
- **Redirecionamento PKCE e cookie de sessão:** Validado em `test_e2_04.js`: `302` inclui `state`, `code_challenge` e `code_challenge_method=S256`; `state` adulterado devolve `400`; cookie `sessao` tem `HttpOnly: true`, `Secure: true`, `SameSite: Lax` e é invisível a `document.cookie`.
- **Cenário (j) — Mesma conta em dois browsers:** Browser 1 cria ocorrência autenticado (`comunicacoes = 1`); Browser 2 entra com a mesma conta, recebe a ocorrência via pull da conta (`cursor:<conta>`) e ao reforçá-la recebe `ja-comunicada`, mantendo `comunicacoes = 1` ([cenario-j-duas-sessoes.png](capturas/cenario-j-duas-sessoes.png)).
- **Sessão expirada com pendentes na fila:** Com `SESSAO_DURACAO_SEG=1`, após expiração do JWT o Service Worker recebe `401`, pára sem erro e sem apagar a pendente e envia `{ tipo: 'sessao-expirada' }`. A página apresenta o banner «Entrar de novo» ([cenario-sessao-expirada.png](capturas/cenario-sessao-expirada.png)). Após nova autenticação, `pedirSync()` é invocado automaticamente e a pendente é entregue uma única vez.

---

## 9 · Consolidação e `navigator.storage.persist()`

- **Armazenamento persistente:** `app.js` invoca `navigator.storage.persist()` no arranque.
  - **Chrome / Chromium:** Em ensaio headless sem instalação prévia devolveu `false` (o Chrome decide automaticamente por heurística de envolvimento/instalação da PWA, devolvendo `true` após instalação ou uso recorrente).
  - **Firefox:** Apresenta pedido explícito de permissão ao utilizador; concedido o pedido, devolve `true` e protege IndexedDB e Cache Storage contra remoção automática sob pressão de disco.
- **Acessibilidade e telemóvel:** Rótulos `<label for="...">` em todos os campos, foco visível (`:focus-visible` com contorno de alto contraste), botões com altura mínima de `44px` em ecrãs móveis e selos de estado com ícones e texto explícito (não dependentes apenas da cor).

---

## 10 · Reflexão (Etapa 4.8)

### 1. Cruzamento com quatro semáforos (raio de 40 m)
Um raio de 40 m cobre o cruzamento inteiro, fundindo problemas em postes diferentes (por exemplo, um apagado e outro avariado). Sem exigir mais trabalho ao cidadão, seria possível distinguir automaticamente os postes recorrendo a:
- **Orientação da câmara / bússola do dispositivo** (`DeviceOrientationEvent` / `heading` do GPS no momento da fotografia ou submissão), indicando para que quadrante/via o cidadão está virado;
- **Subtipo inferido ou metadados de direção da via** (mapa rodoviário / sentido de circulação mais próximo);
- **Análise leve de imagem no servidor** (classificação visual ou comparação de enquadramento) quando existem fotografias associadas.

### 2. O contador `comunicacoes` mede a urgência?
Não diretamente. O contador mede **visibilidade / exposição** e sofre distorções:
- **Tráfego e densidade populacional:** Um pequeno buraco numa avenida movimentada acumula dezenas de comunicações, enquanto um abatimento perigoso numa estrada rural pode ter apenas uma.
- **Identificadores anónimos:** Sem autenticação, um utilizador mal-intencionado pode limpar os dados do browser (gerando novos UUIDs em `X-Cidadao`) para inflacionar artificialmente o contador.
- **Mitigação e impacto do OAuth:** A prioridade municipal deve cruzar `comunicacoes` com a categoria/gravidade, fotografia e densidade da zona (normalização por fluxo da via), além de *rate limiting*. Com **OAuth 2.0**, a contagem passa a ser feita por conta real (`github:<id>`), impedindo que a mesma pessoa duplique votos em vários browsers/dispositivos (como verificado no cenário j) e aumentando o custo de abuso, embora não elimine o viés de zonas com mais trânsito.

### 3. Chaves de idempotência em memória vs MongoDB (`ChaveIdempotencia` + TTL 24 h)
- **Em memória (E2-02):** Se o servidor reiniciasse entre uma primeira tentativa bem-sucedida (cuja resposta se perdeu) e a repetição do cliente, o mapa em memória perdia a chave. A segunda tentativa era tratada como pedido novo, podendo criar uma ocorrência duplicada ou falhar a garantia de idempotência.
- **Em MongoDB com TTL de 24 h (E2-03/E2-04):** A chave é persistida em `ChaveIdempotencia` (com índice único `{ cidadao, chave }`) e sobrevive a reinícios do servidor, devolvendo `Idempotent-Replayed: true` (verificado nos testes).
- **Se a repetição chegar depois de 24 h (após expiração do TTL):** O documento foi removido pelo índice TTL, pelo que o servidor processa o pedido como novo. Para o mesmo cidadão, a deteção de duplicados e o filtro `cidadaos: { $ne: cidadao }` evitam duplicar o contador (devolvendo `200 ja-comunicada`), mas o servidor já não consegue reproduzir o código `201` original nem o cabeçalho `Idempotent-Replayed: true`.

### 4. Dados pessoais e RGPD
O Reporta recolhe e processa:
- **Fotografias:** Podem incluir inadvertidamente rostos de transeuntes ou matrículas de veículos;
- **Localização GPS precisa + hora:** Pode revelar rotinas ou morada do cidadão;
- **Conta OAuth (`github:<id>`, nome):** Identificador pessoal persistente associado ao histórico de comunicações.

**Medidas exigidas pelo RGPD:**
- **Minimização e privacidade por defeito:** Já aplicada ao não expor `cidadaos` nem tokens OAuth nas respostas públicas e ao pedir apenas o âmbito mínimo (`read:user`);
- **Informação transparente e base legal:** Política de privacidade clara antes da comunicação/login;
- **Anonimização de media:** Desfocagem automática de caras e matrículas antes de publicar fotografias a terceiros;
- **Retenção limitada e direitos dos titulares:** Política de apagamento/anonimização das ocorrências e fotografias após resolução, e mecanismos para o cidadão exercer o direito de acesso e eliminação dos seus dados;
- **Segurança:** HTTPS obrigatório em produção, cookies `HttpOnly; Secure; SameSite=Lax` e controlo de acesso ao MongoDB.

---

## 11 · Instruções de arranque do zero e entrega (Secção 6)

### Como obter MongoDB e arrancar o servidor
1. **Base de dados MongoDB:**
   - **Local:** Instalar MongoDB Community Server (ou correr via Docker: `docker run -d -p 27017:27017 --name reporta-mongo mongo:7`) e usar `MONGODB_URI=mongodb://127.0.0.1:27017/reporta`.
   - **Alojada (MongoDB Atlas):** Criar cluster gratuito M0 em `mongodb.com/atlas`, criar utilizador/password, autorizar IP e copiar a connection string `mongodb+srv://...` para `MONGODB_URI`.
2. **Configurar ambiente:**
   ```bash
   cd Sprints/E2-04/servidor
   cp .env.exemplo .env
   # Editar .env com MONGODB_URI, ADMIN_TOKEN, OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET e SESSAO_SEGREDO
   ```
3. **Instalar dependências e iniciar:**
   ```bash
   npm install
   node --env-file=.env servidor.js
   ```
4. Abrir `http://localhost:3000` no browser.

### Vídeo de demonstração (cenários b, d e f)
- **Localização do vídeo (≤ 3 min):** `[inserir link do vídeo gravado pelo grupo após gravação final]`
