let tokenAtual = null;
let expiraEmSegundos = 0;
let temporizador = null;

const areaEntrada = document.getElementById('area-entrada');
const areaSessao = document.getElementById('area-sessao');
const alerta = document.getElementById('alerta');
const formLogin = document.getElementById('form-login');
const inputUtilizador = document.getElementById('utilizador');
const inputPalavraPasse = document.getElementById('palavraPasse');
const sessaoNome = document.getElementById('sessao-nome');
const sessaoPapel = document.getElementById('sessao-papel');
const sessaoExpiracao = document.getElementById('sessao-expiracao');
const sessaoRestante = document.getElementById('sessao-restante');
const btnSugestoes = document.getElementById('btn-sugestoes');
const btnSair = document.getElementById('btn-sair');
const listaSugestoes = document.getElementById('lista-sugestoes');

function mostrarErro(mensagem) {
  alerta.textContent = mensagem;
  alerta.hidden = false;
}

function limparErro() {
  alerta.textContent = '';
  alerta.hidden = true;
}

export function descodificarPayload(token) {
  const partePayload = token.split('.')[1];
  const base64 = partePayload.replace(/-/g, '+').replace(/_/g, '/');
  const preenchida = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binario = atob(preenchida);
  const bytes = Uint8Array.from(binario, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder('utf-8').decode(bytes));
}

function formatarRestante(segundos) {
  const min = Math.floor(segundos / 60);
  const seg = segundos % 60;
  return `${String(min).padStart(2, '0')}:${String(seg).padStart(2, '0')}`;
}

function terminarSessao(mensagemErro = null) {
  tokenAtual = null;
  expiraEmSegundos = 0;
  if (temporizador) {
    clearInterval(temporizador);
    temporizador = null;
  }
  listaSugestoes.replaceChildren();
  areaSessao.hidden = true;
  areaEntrada.hidden = false;
  if (mensagemErro) mostrarErro(mensagemErro);
  else limparErro();
}

function atualizarContador() {
  const restante = Math.max(0, expiraEmSegundos - Math.floor(Date.now() / 1000));
  sessaoRestante.textContent = formatarRestante(restante);
  if (restante <= 0) {
    terminarSessao('Sessão expirada. É necessária nova autenticação.');
  }
}

function iniciarSessao(token) {
  tokenAtual = token;
  const payload = descodificarPayload(token);
  expiraEmSegundos = payload.exp;

  sessaoNome.textContent = payload.nome;
  sessaoPapel.textContent = payload.papel;
  sessaoExpiracao.textContent = new Date(payload.exp * 1000).toLocaleTimeString('pt-PT');
  btnSugestoes.textContent = payload.papel === 'servicos' ? 'Todas as sugestões' : 'As minhas sugestões';

  limparErro();
  listaSugestoes.replaceChildren();
  areaEntrada.hidden = true;
  areaSessao.hidden = false;

  atualizarContador();
  if (temporizador) clearInterval(temporizador);
  temporizador = setInterval(atualizarContador, 1000);
}

export async function pedidoAutenticado(url) {
  const resposta = await fetch(url, {
    headers: { Authorization: `Bearer ${tokenAtual}` },
  });
  if (resposta.status === 401) {
    terminarSessao('Sessão expirada. É necessária nova autenticação.');
    return null;
  }
  return resposta;
}

formLogin.addEventListener('submit', async (evento) => {
  evento.preventDefault();
  limparErro();
  try {
    const resposta = await fetch('/v2/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        utilizador: inputUtilizador.value.trim(),
        palavraPasse: inputPalavraPasse.value,
      }),
    });
    const dados = await resposta.json();
    if (!resposta.ok) {
      mostrarErro(dados.mensagem || 'Não foi possível autenticar.');
      return;
    }
    inputPalavraPasse.value = '';
    iniciarSessao(dados.token);
  } catch {
    mostrarErro('Erro de rede ao contactar o servidor.');
  }
});

btnSugestoes.addEventListener('click', async () => {
  limparErro();
  try {
    const resposta = await pedidoAutenticado('/v2/sugestoes');
    if (!resposta) return;
    if (!resposta.ok) {
      const erro = await resposta.json();
      mostrarErro(erro.mensagem || 'Erro ao carregar sugestões.');
      return;
    }
    const dados = await resposta.json();
    listaSugestoes.replaceChildren();
    for (const s of dados.itens) {
      const li = document.createElement('li');
      const titulo = document.createElement('strong');
      titulo.textContent = s.titulo;
      const detalhes = document.createTextNode(` — ${s.categoria} (${s.estado})`);
      li.append(titulo, detalhes);
      listaSugestoes.appendChild(li);
    }
  } catch {
    mostrarErro('Erro de rede ao obter sugestões.');
  }
});

btnSair.addEventListener('click', () => {
  terminarSessao();
});
