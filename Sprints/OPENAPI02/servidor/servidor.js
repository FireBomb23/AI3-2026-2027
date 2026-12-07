import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  enviarErro, validarCredenciais, autenticar, emitirToken, exigirToken,
} from './autenticacao.js';

const sugestoes = JSON.parse(readFileSync(new URL('./dados/sugestoes.json', import.meta.url), 'utf8'));
const contrato = readFileSync(new URL('../sugestoes.openapi.yaml', import.meta.url));
const PORTA = Number(process.env.PORT) || 3000;

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.use(express.json());

// POST /v2/tokens (criarToken)
app.post('/v2/tokens', async (req, res, next) => {
  try {
    const detalhes = validarCredenciais(req.body);
    if (detalhes.length > 0) return enviarErro(res, 400, 'Credenciais mal formadas.', detalhes);
    const utilizador = await autenticar(req.body);
    if (!utilizador) return enviarErro(res, 401, 'Utilizador ou palavra-passe incorretos.');
    res.set('Cache-Control', 'no-store').json(emitirToken(utilizador));
  } catch (erro) {
    next(erro);
  }
});

// GET /v2/sugestoes (listarSugestoes): um aluno vê só as suas, os serviços veem todas
app.get('/v2/sugestoes', exigirToken, (req, res) => {
  const visiveis = req.utilizador.papel === 'servicos'
    ? sugestoes
    : sugestoes.filter((s) => s.numeroAluno === req.utilizador.sub);
  res.set('Cache-Control', 'private, no-cache').json({
    pagina: 1,
    tamanhoPagina: 20,
    total: visiveis.length,
    itens: visiveis.slice(0, 20),
  });
});

// Contrato publicado
app.get('/v2/openapi.yaml', (req, res) => {
  res.type('application/yaml').send(contrato);
});

app.use('/v2', (req, res) => enviarErro(res, 404, 'Recurso não encontrado.'));
app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));

// Tratamento de erros: JSON mal formado -> 400; qualquer outra exceção -> 500 (sem detalhes internos)
app.use((erro, req, res, next) => {
  if (erro.type === 'entity.parse.failed') {
    return enviarErro(res, 400, 'O corpo do pedido não é JSON válido.');
  }
  console.error(erro);
  enviarErro(res, 500, 'Erro interno do servidor.');
});

app.listen(PORTA, () => console.log(`Servidor em http://localhost:${PORTA}`));
