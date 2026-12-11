const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const COOKIE_PKCE = 'reporta_pkce';
const COOKIE_SESSAO = 'sessao';
const FORNECEDOR = 'github';

const OAUTH_AUTH_URL = process.env.OAUTH_AUTH_URL || 'https://github.com/login/oauth/authorize';
const OAUTH_TOKEN_URL = process.env.OAUTH_TOKEN_URL || 'https://github.com/login/oauth/access_token';
const OAUTH_USER_URL = process.env.OAUTH_USER_URL || 'https://api.github.com/user';

function obterSegredoSessao() {
  return process.env.SESSAO_SEGREDO || 'segredo-desenvolvimento-reporta';
}

function obterDuracaoSessaoSeg() {
  const configurado = Number(process.env.SESSAO_DURACAO_SEG);
  if (!isNaN(configurado) && configurado > 0) {
    return configurado;
  }
  return 24 * 60 * 60; // 24 horas
}

function lerCookies(req) {
  const header = req.headers.cookie;
  const resultado = {};
  if (!header) return resultado;

  for (const par of header.split(';')) {
    const idx = par.indexOf('=');
    if (idx === -1) continue;
    const nome = par.slice(0, idx).trim();
    const valor = par.slice(idx + 1).trim();
    if (nome) {
      resultado[nome] = decodeURIComponent(valor);
    }
  }
  return resultado;
}

function formatarCookie(nome, valor, opcoes = {}) {
  const partes = [`${nome}=${encodeURIComponent(valor)}`];
  partes.push(`Path=${opcoes.path || '/'}`);
  if (opcoes.maxAge !== undefined) {
    partes.push(`Max-Age=${opcoes.maxAge}`);
  }
  partes.push('HttpOnly');
  partes.push('Secure');
  partes.push('SameSite=Lax');
  return partes.join('; ');
}

function compararSeguro(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extrairSessao(req) {
  const cookies = lerCookies(req);
  const token = cookies[COOKIE_SESSAO];
  if (!token) {
    return { presente: false, valida: false, payload: null };
  }

  try {
    const payload = jwt.verify(token, obterSegredoSessao(), { algorithms: ['HS256'] });
    return { presente: true, valida: true, payload };
  } catch (_) {
    return { presente: true, valida: false, payload: null };
  }
}

function criarCookieSessao(identidade, fornecedor, nome) {
  const duracaoSeg = obterDuracaoSessaoSeg();
  const token = jwt.sign(
    { sub: identidade, fornecedor, nome },
    obterSegredoSessao(),
    { algorithm: 'HS256', expiresIn: duracaoSeg }
  );
  return formatarCookie(COOKIE_SESSAO, token, { path: '/', maxAge: duracaoSeg });
}

function limparCookieSessao() {
  return formatarCookie(COOKIE_SESSAO, '', { path: '/', maxAge: 0 });
}

function limparCookiePkce() {
  return formatarCookie(COOKIE_PKCE, '', { path: '/v1/auth', maxAge: 0 });
}

function registarRotasAuth(app) {
  // GET /v1/auth/github/inicio
  app.get('/v1/auth/github/inicio', (req, res) => {
    const clientId = process.env.OAUTH_CLIENT_ID;
    const redirectUri = process.env.OAUTH_URL_RETORNO || `http://localhost:${Number(process.env.PORT) || 3000}/v1/auth/github/retorno`;

    if (!clientId) {
      return res.set('Cache-Control', 'no-store').status(500).json({
        erro: 'OAUTH_CLIENT_ID não configurado no servidor.',
        codigo: 'CONFIGURACAO_OAUTH_INCOMPLETA',
      });
    }

    const state = crypto.randomBytes(32).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    const tokenPkce = jwt.sign(
      { state, code_verifier: codeVerifier },
      obterSegredoSessao(),
      { algorithm: 'HS256', expiresIn: 600 }
    );

    const urlAutorizacao = new URL(OAUTH_AUTH_URL);
    urlAutorizacao.searchParams.set('response_type', 'code');
    urlAutorizacao.searchParams.set('client_id', clientId);
    urlAutorizacao.searchParams.set('redirect_uri', redirectUri);
    urlAutorizacao.searchParams.set('scope', 'read:user');
    urlAutorizacao.searchParams.set('state', state);
    urlAutorizacao.searchParams.set('code_challenge', codeChallenge);
    urlAutorizacao.searchParams.set('code_challenge_method', 'S256');

    res
      .set({
        'Cache-Control': 'no-store',
        'Set-Cookie': formatarCookie(COOKIE_PKCE, tokenPkce, { path: '/v1/auth', maxAge: 600 }),
        Location: urlAutorizacao.toString(),
      })
      .status(302)
      .end();
  });

  // GET /v1/auth/github/retorno
  app.get('/v1/auth/github/retorno', async (req, res) => {
    const cookies = lerCookies(req);
    const cookiePkceLimpo = limparCookiePkce();

    // Tratar recusa explícita do utilizador no fornecedor sem erro 500
    if (req.query.error) {
      const motivo = String(req.query.error);
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
          Location: `/?auth_erro=${encodeURIComponent(motivo)}`,
        })
        .status(302)
        .end();
    }

    const tokenPkce = cookies[COOKIE_PKCE];
    const stateRecebido = req.query.state;
    const code = req.query.code;

    if (!tokenPkce || !stateRecebido) {
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
        })
        .status(400)
        .json({
          erro: 'Parâmetro state ou cookie temporário OAuth ausente.',
          codigo: 'PEDIDO_INVALIDO',
        });
    }

    let dadosPkce;
    try {
      dadosPkce = jwt.verify(tokenPkce, obterSegredoSessao(), { algorithms: ['HS256'] });
    } catch (_) {
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
        })
        .status(400)
        .json({
          erro: 'Cookie temporário OAuth inválido ou expirado.',
          codigo: 'PEDIDO_INVALIDO',
        });
    }

    if (!compararSeguro(String(stateRecebido), String(dadosPkce.state))) {
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
        })
        .status(400)
        .json({
          erro: 'Parâmetro state inválido.',
          codigo: 'PEDIDO_INVALIDO',
        });
    }

    if (!code) {
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
        })
        .status(400)
        .json({
          erro: 'Código de autorização ausente.',
          codigo: 'PEDIDO_INVALIDO',
        });
    }

    const clientId = process.env.OAUTH_CLIENT_ID;
    const clientSecret = process.env.OAUTH_CLIENT_SECRET;
    const redirectUri = process.env.OAUTH_URL_RETORNO || `http://localhost:${Number(process.env.PORT) || 3000}/v1/auth/github/retorno`;

    try {
      const respToken = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code: String(code),
          redirect_uri: redirectUri,
          code_verifier: dadosPkce.code_verifier,
        }),
      });

      if (!respToken.ok) {
        return res
          .set({
            'Cache-Control': 'no-store',
            'Set-Cookie': cookiePkceLimpo,
            Location: '/?auth_erro=troca_token_falhou',
          })
          .status(302)
          .end();
      }

      const dadosToken = await respToken.json();
      if (!dadosToken || !dadosToken.access_token) {
        return res
          .set({
            'Cache-Control': 'no-store',
            'Set-Cookie': cookiePkceLimpo,
            Location: '/?auth_erro=token_ausente',
          })
          .status(302)
          .end();
      }

      const respUser = await fetch(OAUTH_USER_URL, {
        headers: {
          Authorization: `Bearer ${dadosToken.access_token}`,
          Accept: 'application/json',
          'User-Agent': 'Reporta-PWA',
        },
      });

      if (!respUser.ok) {
        return res
          .set({
            'Cache-Control': 'no-store',
            'Set-Cookie': cookiePkceLimpo,
            Location: '/?auth_erro=perfil_indisponivel',
          })
          .status(302)
          .end();
      }

      const perfil = await respUser.json();
      const idConta = perfil && perfil.id !== undefined ? String(perfil.id) : null;
      if (!idConta) {
        return res
          .set({
            'Cache-Control': 'no-store',
            'Set-Cookie': cookiePkceLimpo,
            Location: '/?auth_erro=identidade_invalida',
          })
          .status(302)
          .end();
      }

      const nome = String(perfil.name || perfil.login || 'Cidadão autenticado');
      const identidade = `${FORNECEDOR}:${idConta}`;
      const cookieSessao = criarCookieSessao(identidade, FORNECEDOR, nome);

      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': [cookiePkceLimpo, cookieSessao],
          Location: '/?auth=ok',
        })
        .status(302)
        .end();
    } catch (_) {
      return res
        .set({
          'Cache-Control': 'no-store',
          'Set-Cookie': cookiePkceLimpo,
          Location: '/?auth_erro=erro_comunicacao_fornecedor',
        })
        .status(302)
        .end();
    }
  });

  // GET /v1/sessao
  app.get('/v1/sessao', (req, res) => {
    const sessao = extrairSessao(req);
    if (!sessao.valida || !sessao.payload) {
      return res.set('Cache-Control', 'private, no-store').status(200).json({
        autenticado: false,
      });
    }

    return res.set('Cache-Control', 'private, no-store').status(200).json({
      autenticado: true,
      fornecedor: sessao.payload.fornecedor,
      nome: sessao.payload.nome,
      identidade: sessao.payload.sub,
    });
  });

  // DELETE /v1/sessao
  app.delete('/v1/sessao', (req, res) => {
    res
      .set({
        'Cache-Control': 'no-store',
        'Set-Cookie': limparCookieSessao(),
      })
      .status(204)
      .end();
  });
}

module.exports = {
  extrairSessao,
  registarRotasAuth,
};
