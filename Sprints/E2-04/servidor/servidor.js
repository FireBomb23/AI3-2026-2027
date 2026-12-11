const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const { distanciaEmMetros } = require('./geo.js');
const { Ocorrencia, Fotografia, ChaveIdempotencia, Contador } = require('./modelos.js');
const { extrairSessao, registarRotasAuth } = require('./auth.js');

const app = express();
const PORTO = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'trocar-por-token-admin';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CATEGORIAS = [
  {
    codigo: 'buraco',
    nome: 'Buraco na via',
    exemplos: 'buraco, abatimento do pavimento, tampa de esgoto solta',
    raio: 15,
  },
  {
    codigo: 'semaforo',
    nome: 'Semáforo avariado',
    exemplos: 'semáforo apagado, intermitente ou fora de tempo',
    raio: 40,
  },
  {
    codigo: 'iluminacao',
    nome: 'Iluminação pública',
    exemplos: 'candeeiro apagado ou intermitente',
    raio: 20,
  },
  {
    codigo: 'sinalizacao',
    nome: 'Sinalização de trânsito',
    exemplos: 'sinal caído, rodado ou ilegível',
    raio: 20,
  },
  {
    codigo: 'outro',
    nome: 'Outro problema',
    exemplos: 'qualquer outro problema na via pública',
    raio: 10,
  },
];

const CODIGOS_CATEGORIA = new Set(CATEGORIAS.map((c) => c.codigo));
const ESTADOS_VALIDOS = new Set(['aberta', 'em-resolucao', 'resolvida']);

// Simulação de falhas
let simulacoes503 = Number(process.env.SIMULAR_503) || 0;
const perdasSimuladas = new Set();

// Fila de promessas por categoria para serializar procurar -> decidir -> escrever em POST /v1/ocorrencias
const filasPorCategoria = new Map();

function enfileirarPorCategoria(categoria, tarefa) {
  const anterior = filasPorCategoria.get(categoria) || Promise.resolve();
  const proxima = anterior.then(tarefa, tarefa);
  filasPorCategoria.set(categoria, proxima);
  return proxima;
}

// Incremento atómico do contador global de versão
async function proximoValorVersao() {
  const doc = await Contador.findOneAndUpdate(
    { _id: 'versao' },
    { $inc: { valor: 1 } },
    { upsert: true, new: true }
  );
  return doc.valor;
}

async function obterCursorAtual() {
  const doc = await Contador.findById('versao').lean();
  return doc ? doc.valor : 0;
}

// Sanitiza a ocorrência para cumprir estritamente o esquema OpenAPI (sem expor cidadaos nem _id)
function sanitizarOcorrencia(occ) {
  const obj = typeof occ.toJSON === 'function' ? occ.toJSON() : occ;
  return {
    id: obj.id,
    categoria: obj.categoria,
    descricao: obj.descricao,
    localizacao: {
      lat: obj.localizacao.lat,
      lng: obj.localizacao.lng,
      precisao: obj.localizacao.precisao !== undefined ? obj.localizacao.precisao : 0,
    },
    temFotografia: Boolean(obj.temFotografia),
    estado: obj.estado,
    comunicacoes: obj.comunicacoes,
    criadaEm: obj.criadaEm,
    atualizadaEm: obj.atualizadaEm,
    versao: obj.versao,
  };
}

// Função pura para procurar semelhantes (usa distanciaEmMetros de geo.js)
function procurarSemelhantes(categoria, localizacao, excluir = [], listaOcorrencias = []) {
  const cat = CATEGORIAS.find((c) => c.codigo === categoria);
  if (!cat) return [];
  const raioMaximo = cat.raio;
  const excluirSet = new Set((excluir || []).map(String));

  const candidatas = [];
  for (const occ of listaOcorrencias) {
    if (occ.categoria !== categoria) continue;
    if (occ.estado === 'resolvida') continue;
    if (excluirSet.has(String(occ.id))) continue;

    const dist = distanciaEmMetros(occ.localizacao, localizacao);
    if (dist <= raioMaximo) {
      candidatas.push({ ocorrencia: occ, distancia: dist });
    }
  }

  return candidatas.sort((a, b) => a.distancia - b.distancia);
}

// Reforço atómico com uma única operação updateOne
async function reforcarAtomicamente(id, cidadao) {
  const agoraIso = new Date().toISOString();
  const resUpdate = await Ocorrencia.updateOne(
    {
      id,
      estado: { $ne: 'resolvida' },
      cidadaos: { $ne: cidadao },
    },
    {
      $inc: { comunicacoes: 1 },
      $addToSet: { cidadaos: cidadao },
      $set: { atualizadaEm: agoraIso },
    }
  );

  if (resUpdate.modifiedCount === 1) {
    const novaVersao = await proximoValorVersao();
    const atualizada = await Ocorrencia.findOneAndUpdate(
      { id },
      { $set: { versao: novaVersao } },
      { new: true }
    ).lean();
    return { tipo: 'reforcada', ocorrencia: atualizada };
  }

  const existente = await Ocorrencia.findOne({ id }).lean();
  if (!existente) {
    return { tipo: 'nao-encontrada' };
  }
  if (existente.estado === 'resolvida') {
    return { tipo: 'resolvida' };
  }
  return { tipo: 'ja-comunicada', ocorrencia: existente };
}

// Canonicalização de corpo para comparação semântica estrita
function canonicalizar(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(canonicalizar);
  const ordenado = {};
  for (const chave of Object.keys(obj).sort()) {
    ordenado[chave] = canonicalizar(obj[chave]);
  }
  return ordenado;
}

// Middlewares globais
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Middleware para simulação de 503
app.use((req, res, next) => {
  if (simulacoes503 > 0) {
    simulacoes503 -= 1;
    return res
      .set({
        'Retry-After': '2',
        'Cache-Control': 'no-store',
      })
      .status(503)
      .json({
        erro: 'Serviço temporariamente indisponível.',
        codigo: 'SERVICO_INDISPONIVEL',
      });
  }
  next();
});

// Middleware para identificar o cidadão:
// 1) Sessão válida -> conta (<fornecedor>:<id>)
// 2) Cookie de sessão presente mas inválido/expirado -> 401
// 3) Sem cookie de sessão -> X-Cidadao (UUID)
function exigirCidadao(req, res, next) {
  const sessao = extrairSessao(req);
  if (sessao.presente) {
    if (!sessao.valida || !sessao.payload || !sessao.payload.sub) {
      return res.set('Cache-Control', 'no-store').status(401).json({
        erro: 'Sessão inválida ou expirada.',
        codigo: 'NAO_AUTENTICADO',
      });
    }
    req.cidadao = sessao.payload.sub;
    return next();
  }

  const cidadao = req.headers['x-cidadao'];
  if (!cidadao || !UUID_REGEX.test(cidadao)) {
    return res.set('Cache-Control', 'no-store').status(401).json({
      erro: 'Identificação do cidadão (X-Cidadao ou sessão) ausente ou inválida.',
      codigo: 'NAO_AUTENTICADO',
    });
  }
  req.cidadao = cidadao;
  next();
}

// Registar rotas de autenticação OAuth 2.0 PKCE e sessão
registarRotasAuth(app);

// Middleware de verificação prévia de Idempotency-Key em MongoDB
async function verificarIdempotencia(req, res, next) {
  try {
    const chave = req.headers['idempotency-key'];
    if (!chave) {
      return next();
    }

    if (!UUID_REGEX.test(chave)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'O cabeçalho Idempotency-Key deve ser um UUID válido.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const registo = await ChaveIdempotencia.findOne({ cidadao: req.cidadao, chave }).lean();
    if (!registo) {
      return next();
    }

    const corpoAtualCanonico = JSON.stringify(canonicalizar(req.body || {}));
    if (corpoAtualCanonico === registo.corpoCanonico) {
      const headers = {
        'Cache-Control': 'no-store',
        'Idempotent-Replayed': 'true',
      };
      if (registo.location) {
        headers.Location = registo.location;
      }
      return res.set(headers).status(registo.status).json(registo.resposta);
    }

    return res.set('Cache-Control', 'no-store').status(409).json({
      erro: 'Idempotency-Key já utilizada anteriormente com corpo diferente.',
      codigo: 'CONFLITO_IDEMPOTENCIA',
    });
  } catch (err) {
    next(err);
  }
}

// Gravação da chave de idempotência após sucesso e simulação de perda de resposta
async function concluirPedidoIdempotente(req, res, status, resposta, location = null) {
  const chave = req.headers['idempotency-key'];
  const cidadao = req.cidadao;

  if (chave && cidadao) {
    const corpoCanonico = JSON.stringify(canonicalizar(req.body || {}));
    try {
      await ChaveIdempotencia.create({
        cidadao,
        chave,
        corpoCanonico,
        status,
        resposta,
        location,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        const existente = await ChaveIdempotencia.findOne({ cidadao, chave }).lean();
        if (existente) {
          if (existente.corpoCanonico === corpoCanonico) {
            const headers = {
              'Cache-Control': 'no-store',
              'Idempotent-Replayed': 'true',
            };
            if (existente.location) {
              headers.Location = existente.location;
            }
            return res.set(headers).status(existente.status).json(existente.resposta);
          }
          return res.set('Cache-Control', 'no-store').status(409).json({
            erro: 'Idempotency-Key já utilizada anteriormente com corpo diferente.',
            codigo: 'CONFLITO_IDEMPOTENCIA',
          });
        }
      }
      throw err;
    }

    if (process.env.SIMULAR_PERDA_RESPOSTA === '1') {
      const chavePerda = `${cidadao}:${chave}`;
      if (!perdasSimuladas.has(chavePerda)) {
        perdasSimuladas.add(chavePerda);
        return req.socket.destroy();
      }
    }
  }

  const headers = { 'Cache-Control': 'no-store' };
  if (location) headers.Location = location;
  return res.set(headers).status(status).json(resposta);
}

// 1. GET /v1/categorias
app.get('/v1/categorias', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').status(200).json(CATEGORIAS);
});

// 2. GET /v1/ocorrencias/semelhantes
app.get('/v1/ocorrencias/semelhantes', async (req, res, next) => {
  try {
    const { categoria, lat, lng } = req.query;

    if (!categoria || !CODIGOS_CATEGORIA.has(categoria)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Categoria inválida ou não suportada.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const numLat = Number(lat);
    const numLng = Number(lng);
    if (isNaN(numLat) || numLat < -90 || numLat > 90 || isNaN(numLng) || numLng < -180 || numLng > 180) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Coordenadas geográficas inválidas.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const candidatasBD = await Ocorrencia.find({
      categoria,
      estado: { $ne: 'resolvida' },
    }).lean();

    const semelhantes = procurarSemelhantes(categoria, { lat: numLat, lng: numLng }, [], candidatasBD);
    const candidatas = semelhantes.slice(0, 5).map((item) => ({
      ocorrencia: sanitizarOcorrencia(item.ocorrencia),
      distancia: item.distancia,
    }));

    res.set('Cache-Control', 'no-store').status(200).json({ candidatas });
  } catch (err) {
    next(err);
  }
});

// 3. GET /v1/ocorrencias (mapa / bbox)
app.get('/v1/ocorrencias', async (req, res, next) => {
  try {
    const { bbox } = req.query;
    const BBOX_REGEX = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/;

    if (!bbox || !BBOX_REGEX.test(bbox)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Parâmetro bbox ausente ou em formato inválido (minLng,minLat,maxLng,maxLat).',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const [minLng, minLat, maxLng, maxLat] = bbox.split(',').map(Number);
    const docs = await Ocorrencia.find({
      estado: { $ne: 'resolvida' },
      'localizacao.lat': { $gte: minLat, $lte: maxLat },
      'localizacao.lng': { $gte: minLng, $lte: maxLng },
    }).lean();

    res.set('Cache-Control', 'no-store').status(200).json(docs.map(sanitizarOcorrencia));
  } catch (err) {
    next(err);
  }
});

// 4. POST /v1/ocorrencias (criar ou reforçar com deteção de duplicados)
app.post('/v1/ocorrencias', exigirCidadao, verificarIdempotencia, async (req, res, next) => {
  try {
    const { categoria, descricao, localizacao, fotografia, recusadas } = req.body || {};

    // Validação de categoria
    if (!categoria || !CODIGOS_CATEGORIA.has(categoria)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Categoria inválida ou não suportada.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    // Validação de descrição (10 a 500 caracteres)
    if (typeof descricao !== 'string' || descricao.length < 10 || descricao.length > 500) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'A descrição deve ter entre 10 e 500 caracteres.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    // Validação de localização
    if (!localizacao || typeof localizacao !== 'object') {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Objeto de localização obrigatório.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const lat = Number(localizacao.lat);
    const lng = Number(localizacao.lng);
    if (isNaN(lat) || lat < -90 || lat > 90 || isNaN(lng) || lng < -180 || lng > 180) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Latitude ou longitude inválidas.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const precisao = localizacao.precisao !== undefined ? Number(localizacao.precisao) : 0;
    if (isNaN(precisao) || precisao < 0) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Precisão de localização inválida.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    // Validação de fotografia (data URL JPEG até 300 KB)
    let bufferFoto = null;
    if (fotografia !== undefined && fotografia !== null) {
      if (typeof fotografia !== 'string' || !fotografia.startsWith('data:image/jpeg;base64,')) {
        return res.set('Cache-Control', 'no-store').status(400).json({
          erro: 'A fotografia deve ser um data URL no formato data:image/jpeg;base64,',
          codigo: 'PEDIDO_INVALIDO',
        });
      }

      const base64Parte = fotografia.slice('data:image/jpeg;base64,'.length);
      bufferFoto = Buffer.from(base64Parte, 'base64');
      if (bufferFoto.length > 300 * 1024) {
        return res.set('Cache-Control', 'no-store').status(400).json({
          erro: 'A fotografia excede o limite máximo de 300 KB.',
          codigo: 'PEDIDO_INVALIDO',
        });
      }
    }

    // Validação de recusadas
    if (recusadas !== undefined && !Array.isArray(recusadas)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'O campo recusadas deve ser uma lista de identificadores.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const locNormalizada = { lat, lng, precisao };

    // Serializar secção procurar -> decidir -> escrever por categoria
    const resultadoOperacao = await enfileirarPorCategoria(categoria, async () => {
      const candidatasBD = await Ocorrencia.find({
        categoria,
        estado: { $ne: 'resolvida' },
      }).lean();

      const semelhantes = procurarSemelhantes(categoria, locNormalizada, recusadas || [], candidatasBD);

      if (semelhantes.length === 0) {
        const novaId = crypto.randomUUID();
        const agoraIso = new Date().toISOString();
        const versao = await proximoValorVersao();

        const novaOcorrencia = await Ocorrencia.create({
          id: novaId,
          categoria,
          descricao,
          localizacao: locNormalizada,
          temFotografia: Boolean(bufferFoto),
          estado: 'aberta',
          comunicacoes: 1,
          criadaEm: agoraIso,
          atualizadaEm: agoraIso,
          versao,
          cidadaos: [req.cidadao],
        });

        if (bufferFoto) {
          await Fotografia.create({
            ocorrenciaId: novaId,
            dados: bufferFoto,
          });
        }

        return {
          status: 201,
          location: `/v1/ocorrencias/${novaId}`,
          corpo: {
            resultado: 'criada',
            ocorrencia: sanitizarOcorrencia(novaOcorrencia),
          },
        };
      }

      const maisProxima = semelhantes[0].ocorrencia;
      const reforco = await reforcarAtomicamente(maisProxima.id, req.cidadao);
      if (reforco.tipo === 'reforcada' || reforco.tipo === 'ja-comunicada') {
        return {
          status: 200,
          location: `/v1/ocorrencias/${maisProxima.id}`,
          corpo: {
            resultado: reforco.tipo,
            ocorrencia: sanitizarOcorrencia(reforco.ocorrencia),
          },
        };
      }

      return {
        status: 410,
        corpo: {
          erro: 'A ocorrência já se encontra resolvida e não pode ser reforçada.',
          codigo: 'OCORRENCIA_RESOLVIDA',
        },
      };
    });

    if (resultadoOperacao.status >= 400) {
      return res.set('Cache-Control', 'no-store').status(resultadoOperacao.status).json(resultadoOperacao.corpo);
    }

    return await concluirPedidoIdempotente(
      req,
      res,
      resultadoOperacao.status,
      resultadoOperacao.corpo,
      resultadoOperacao.location
    );
  } catch (err) {
    next(err);
  }
});

// 5. POST /v1/ocorrencias/{id}/reforcos (reforço direto)
app.post('/v1/ocorrencias/:id/reforcos', exigirCidadao, verificarIdempotencia, async (req, res, next) => {
  try {
    const { id } = req.params;
    const reforco = await reforcarAtomicamente(id, req.cidadao);

    if (reforco.tipo === 'nao-encontrada') {
      return res.set('Cache-Control', 'no-store').status(404).json({
        erro: 'Ocorrência não encontrada.',
        codigo: 'NAO_ENCONTRADO',
      });
    }

    if (reforco.tipo === 'resolvida') {
      return res.set('Cache-Control', 'no-store').status(410).json({
        erro: 'A ocorrência já se encontra resolvida e não pode ser reforçada.',
        codigo: 'OCORRENCIA_RESOLVIDA',
      });
    }

    const status = reforco.tipo === 'reforcada' ? 201 : 200;
    const respostaCorpo = {
      resultado: reforco.tipo,
      ocorrencia: sanitizarOcorrencia(reforco.ocorrencia),
    };

    return await concluirPedidoIdempotente(req, res, status, respostaCorpo);
  } catch (err) {
    next(err);
  }
});

// 6. GET /v1/ocorrencias/{id}/fotografia
app.get('/v1/ocorrencias/:id/fotografia', async (req, res, next) => {
  try {
    const { id } = req.params;
    const foto = await Fotografia.findOne({ ocorrenciaId: id }).lean();

    if (!foto || !foto.dados) {
      return res.set('Cache-Control', 'no-store').status(404).json({
        erro: 'Fotografia não encontrada para esta ocorrência.',
        codigo: 'NAO_ENCONTRADO',
      });
    }

    const bufferFoto = Buffer.isBuffer(foto.dados) ? foto.dados : Buffer.from(foto.dados.buffer);
    res
      .set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-store',
      })
      .status(200)
      .send(bufferFoto);
  } catch (err) {
    next(err);
  }
});

// 7. GET /v1/ocorrencias/alteracoes?desde=
app.get('/v1/ocorrencias/alteracoes', exigirCidadao, async (req, res, next) => {
  try {
    const { desde } = req.query;

    if (desde === undefined || !/^\d+$/.test(String(desde))) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Parâmetro desde ausente ou deve ser um inteiro não-negativo.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const cursorDesde = Number(desde);
    const [docs, cursorAtual] = await Promise.all([
      Ocorrencia.find({
        cidadaos: req.cidadao,
        versao: { $gt: cursorDesde },
      })
        .sort({ versao: 1 })
        .lean(),
      obterCursorAtual(),
    ]);

    res.set('Cache-Control', 'private, no-store').status(200).json({
      alteracoes: docs.map(sanitizarOcorrencia),
      cursor: cursorAtual,
    });
  } catch (err) {
    next(err);
  }
});

// 8. PATCH /v1/admin/ocorrencias/{id}
app.patch('/v1/admin/ocorrencias/:id', async (req, res, next) => {
  try {
    const token = req.headers['x-admin-token'];
    if (!token || token !== ADMIN_TOKEN) {
      return res.set('Cache-Control', 'no-store').status(403).json({
        erro: 'Acesso proibido: token de administração inválido ou ausente.',
        codigo: 'ACESSO_PROIBIDO',
      });
    }

    const { id } = req.params;
    const { estado } = req.body || {};
    if (!estado || !ESTADOS_VALIDOS.has(estado)) {
      return res.set('Cache-Control', 'no-store').status(400).json({
        erro: 'Estado inválido. Valores aceites: aberta, em-resolucao, resolvida.',
        codigo: 'PEDIDO_INVALIDO',
      });
    }

    const existe = await Ocorrencia.exists({ id });
    if (!existe) {
      return res.set('Cache-Control', 'no-store').status(404).json({
        erro: 'Ocorrência não encontrada.',
        codigo: 'NAO_ENCONTRADO',
      });
    }

    const novaVersao = await proximoValorVersao();
    const atualizada = await Ocorrencia.findOneAndUpdate(
      { id },
      {
        $set: {
          estado,
          versao: novaVersao,
          atualizadaEm: new Date().toISOString(),
        },
      },
      { new: true }
    ).lean();

    res.set('Cache-Control', 'no-store').status(200).json(sanitizarOcorrencia(atualizada));
  } catch (err) {
    next(err);
  }
});

// Middleware 404 para rotas inexistentes
app.use((req, res) => {
  res.set('Cache-Control', 'no-store').status(404).json({
    erro: `Recurso não encontrado: ${req.method} ${req.originalUrl}`,
    codigo: 'NAO_ENCONTRADO',
  });
});

// Tratamento de erros gerais e JSON malformado
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.status === 400) {
    return res.set('Cache-Control', 'no-store').status(400).json({
      erro: 'Corpo do pedido não é um JSON válido.',
      codigo: 'PEDIDO_INVALIDO',
    });
  }
  console.error('Erro não tratado:', err);
  res.set('Cache-Control', 'no-store').status(500).json({
    erro: 'Erro interno do servidor.',
    codigo: 'ERRO_INTERNO',
  });
});

async function iniciar() {
  if (!MONGODB_URI) {
    console.error('Erro fatal: variável de ambiente MONGODB_URI não definida.');
    process.exit(1);
  }

  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    await Promise.all([
      Ocorrencia.syncIndexes(),
      Fotografia.syncIndexes(),
      ChaveIdempotencia.syncIndexes(),
    ]);
    console.log('Ligação ao MongoDB estabelecida com sucesso.');
  } catch (err) {
    console.error('Erro fatal: não foi possível ligar ao MongoDB:', err.message);
    process.exit(1);
  }

  app.listen(PORTO, () => {
    console.log(`Servidor Reporta ativo em http://localhost:${PORTO}`);
  });
}

if (require.main === module) {
  iniciar();
}

module.exports = {
  app,
  iniciar,
  procurarSemelhantes,
  CATEGORIAS,
};
