// Módulo principal da PWA Reporta: Service Worker, OAuth/sessão, pedirSync, backoff e vista «As minhas comunicações»

(function () {
  let registoSW = null;
  let falhasSeguidas = 0;
  let timerBackoff = null;
  let usaBackgroundSync = false;

  function tempoDeEspera(falhas) {
    const segundos = [1, 2, 4, 8, 16, 32, 60];
    const base = segundos[Math.min(falhas, segundos.length) - 1];
    const variacao = 0.7 + Math.random() * 0.6; // entre 70 % e 130 % do valor base
    return Math.round(base * variacao * 1000);
  }

  function atualizarEstadoRede() {
    const selo = document.getElementById('indicador-rede');
    if (!selo) return;
    if (navigator.onLine) {
      selo.textContent = '● Com ligação';
    } else {
      selo.textContent = '○ Sem ligação (offline)';
    }
  }

  function definirEstadoSync(texto) {
    const el = document.getElementById('estado-sync');
    if (el) el.textContent = texto;
  }

  function atualizarInterfaceSessao(sessao) {
    const btnEntrar = document.getElementById('btn-entrar-oauth');
    const infoUtilizador = document.getElementById('info-utilizador');
    const nomeUtilizador = document.getElementById('nome-utilizador');
    const bannerExpirada = document.getElementById('banner-sessao-expirada');

    if (sessao && sessao.autenticado) {
      if (btnEntrar) btnEntrar.hidden = true;
      if (infoUtilizador) infoUtilizador.hidden = false;
      if (nomeUtilizador) nomeUtilizador.textContent = `👤 ${sessao.nome || sessao.identidade}`;
      if (bannerExpirada) bannerExpirada.hidden = true;
    } else {
      if (btnEntrar) btnEntrar.hidden = false;
      if (infoUtilizador) infoUtilizador.hidden = true;
      if (nomeUtilizador) nomeUtilizador.textContent = '';
    }
  }

  async function carregarSessao() {
    const guardada = await ReportaBD.obterSessaoGuardada();
    if (guardada) {
      atualizarInterfaceSessao(guardada);
    }

    if (navigator.onLine) {
      try {
        const resp = await fetch('/v1/sessao', { credentials: 'same-origin' });
        if (resp.ok) {
          const dados = await resp.json();
          await ReportaBD.guardarSessao(dados);
          atualizarInterfaceSessao(dados);
          return dados;
        }
      } catch (_) {
        // Mantém a última sessão guardada em meta
      }
    }
    return guardada || { autenticado: false };
  }

  function verificarParametrosAuthUrl() {
    const params = new URLSearchParams(window.location.search);
    const erroAuth = params.get('auth_erro');
    const authOk = params.get('auth');
    const bannerErro = document.getElementById('banner-auth-erro');

    if (erroAuth && bannerErro) {
      bannerErro.textContent =
        erroAuth === 'access_denied'
          ? 'Autenticação cancelada pelo utilizador no fornecedor OAuth. Pode continuar anonimamente.'
          : `Não foi possível concluir a autenticação (${erroAuth}).`;
      bannerErro.hidden = false;
    }

    if (erroAuth || authOk) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    return authOk === 'ok';
  }

  async function pedirArmazenamentoPersistente() {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      try {
        const persistente = await navigator.storage.persist();
        console.log('[Reporta] navigator.storage.persist():', persistente);
      } catch (_) {
        // Ignora erro de API
      }
    }
  }

  async function pedirSync() {
    if (!('serviceWorker' in navigator)) return;

    const registo = registoSW || (await navigator.serviceWorker.ready);
    registoSW = registo;

    if ('sync' in registo) {
      usaBackgroundSync = true;
      try {
        await registo.sync.register('sincronizar-reporta');
        definirEstadoSync('Sincronização agendada (Background Sync).');
        return;
      } catch (_) {
        // Segue para plano B
      }
    }

    usaBackgroundSync = false;
    if (registo.active) {
      registo.active.postMessage({ tipo: 'sincronizar' });
      definirEstadoSync('A sincronizar (plano B)…');
    }
  }

  function agendarNovaTentativaBackoff() {
    if (timerBackoff) clearTimeout(timerBackoff);
    falhasSeguidas += 1;
    const esperaMs = tempoDeEspera(falhasSeguidas);
    definirEstadoSync(`Erro na sincronização. Nova tentativa em ${(esperaMs / 1000).toFixed(1)} s…`);
    timerBackoff = setTimeout(() => {
      timerBackoff = null;
      if (navigator.onLine) {
        pedirSync();
      }
    }, esperaMs);
  }

  function formatarEstadoOcorrencia(estado) {
    if (estado === 'em-resolucao') return 'Em resolução';
    if (estado === 'resolvida') return 'Resolvida';
    return 'Aberta';
  }

  async function renderizarMinhasComunicacoes() {
    const container = document.getElementById('lista-comunicacoes');
    const resumo = document.getElementById('resumo-minhas');
    if (!container) return;

    const [pendentes, minhas, ocorrencias] = await Promise.all([
      ReportaBD.lerTodasPendentes(),
      ReportaBD.lerMinhas(),
      ReportaBD.lerTodasOcorrencias(),
    ]);

    const mapaOcorrencias = new Map(ocorrencias.map((o) => [o.id, o]));
    const idsEmMinhas = new Set(minhas.map((m) => m.ocorrenciaId));
    const remotasDaConta = ocorrencias
      .filter((o) => !idsEmMinhas.has(o.id))
      .sort((a, b) => (b.versao || 0) - (a.versao || 0));

    const totalConfirmadas = minhas.length + remotasDaConta.length;
    if (resumo) {
      resumo.textContent = `${pendentes.length} por enviar · ${totalConfirmadas} confirmadas`;
    }

    if (pendentes.length === 0 && totalConfirmadas === 0) {
      container.innerHTML = '<p class="nota">Ainda não existem comunicações registadas neste dispositivo.</p>';
      return;
    }

    container.innerHTML = '';

    // 1. Pendentes na fila de saída
    for (const p of [...pendentes].reverse()) {
      const cartao = document.createElement('article');
      cartao.className = 'item-comunicacao';

      const topo = document.createElement('div');
      topo.className = 'item-comunicacao-topo';

      const titulo = document.createElement('strong');
      const nomeCat = window.ReportaFormulario
        ? window.ReportaFormulario.obterNomeCategoria(p.categoria)
        : p.categoria || 'Ocorrência';
      titulo.textContent = p.tipo === 'reforco' ? `Reforço · ${nomeCat}` : nomeCat;

      const selo = document.createElement('span');
      if (p.erro) {
        selo.className = 'selo selo-erro';
        selo.textContent = `✖ Erro: ${p.erro}`;
      } else {
        selo.className = 'selo selo-pendente';
        const n = p.tentativas || 0;
        selo.textContent = `⏳ Por enviar (${n} ${n === 1 ? 'tentativa' : 'tentativas'})`;
      }

      topo.append(titulo, selo);

      const desc = document.createElement('p');
      desc.textContent = p.descricao || `Ocorrência ${p.ocorrenciaId}`;

      cartao.append(topo, desc);

      if (p.erro && String(p.erro).startsWith('410')) {
        const acoes = document.createElement('div');
        acoes.className = 'acoes-candidata';
        const btnNova = document.createElement('button');
        btnNova.type = 'button';
        btnNova.className = 'btn btn-pequeno';
        btnNova.textContent = 'Comunicar como nova';
        btnNova.addEventListener('click', async () => {
          await ReportaBD.apagarPendente(p.idLocal);
          if (window.ReportaFormulario) {
            window.ReportaFormulario.preencherComoNova(p.categoria, p.descricao);
          }
          await renderizarMinhasComunicacoes();
        });
        acoes.appendChild(btnNova);
        cartao.appendChild(acoes);
      }

      container.appendChild(cartao);
    }

    // 2. Comunicações confirmadas neste dispositivo (minhas + ocorrencias)
    for (const m of minhas) {
      const occ = mapaOcorrencias.get(m.ocorrenciaId);
      const cartao = document.createElement('article');
      cartao.className = 'item-comunicacao';

      const topo = document.createElement('div');
      topo.className = 'item-comunicacao-topo';

      const titulo = document.createElement('strong');
      const nomeCat = occ && window.ReportaFormulario
        ? window.ReportaFormulario.obterNomeCategoria(occ.categoria)
        : 'Ocorrência';
      titulo.textContent = nomeCat;

      const selos = document.createElement('div');
      selos.style.display = 'flex';
      selos.style.gap = '0.35rem';
      selos.style.flexWrap = 'wrap';

      const idCurto = String(m.ocorrenciaId).slice(0, 8);
      const seloResultado = document.createElement('span');
      const totalCom = occ ? occ.comunicacoes : 1;

      if (m.resultado === 'criada') {
        seloResultado.className = 'selo selo-ok';
        seloResultado.textContent = `✔ Criada — n.º ${idCurto}`;
      } else if (m.resultado === 'reforcada') {
        seloResultado.className = 'selo selo-info';
        seloResultado.textContent = `➕ Juntada à n.º ${idCurto} (${totalCom} comunicações)`;
      } else {
        seloResultado.className = 'selo selo-info';
        seloResultado.textContent = `ℹ Já tinha comunicado`;
      }

      selos.appendChild(seloResultado);

      if (occ) {
        const seloEstado = document.createElement('span');
        seloEstado.className = 'selo selo-estado';
        seloEstado.textContent = `Estado: ${formatarEstadoOcorrencia(occ.estado)}`;
        selos.appendChild(seloEstado);
      }

      topo.append(titulo, selos);

      const desc = document.createElement('p');
      desc.textContent = (occ && occ.descricao) || m.descricaoOriginal || '';

      const meta = document.createElement('p');
      meta.className = 'meta-comunicacao';
      meta.textContent = occ
        ? `Comunicações totais: ${occ.comunicacoes} · Versão ${occ.versao}`
        : `Ocorrência ${m.ocorrenciaId}`;

      cartao.append(topo, desc, meta);
      container.appendChild(cartao);
    }

    // 3. Ocorrências sincronizadas da conta a partir de outros dispositivos
    for (const occ of remotasDaConta) {
      const cartao = document.createElement('article');
      cartao.className = 'item-comunicacao';

      const topo = document.createElement('div');
      topo.className = 'item-comunicacao-topo';

      const titulo = document.createElement('strong');
      titulo.textContent = window.ReportaFormulario
        ? window.ReportaFormulario.obterNomeCategoria(occ.categoria)
        : occ.categoria;

      const selos = document.createElement('div');
      selos.style.display = 'flex';
      selos.style.gap = '0.35rem';
      selos.style.flexWrap = 'wrap';

      const idCurto = String(occ.id).slice(0, 8);
      const seloConta = document.createElement('span');
      seloConta.className = 'selo selo-info';
      seloConta.textContent = `☁ Conta — n.º ${idCurto}`;

      const seloEstado = document.createElement('span');
      seloEstado.className = 'selo selo-estado';
      seloEstado.textContent = `Estado: ${formatarEstadoOcorrencia(occ.estado)}`;

      selos.append(seloConta, seloEstado);
      topo.append(titulo, selos);

      const desc = document.createElement('p');
      desc.textContent = occ.descricao;

      const meta = document.createElement('p');
      meta.className = 'meta-comunicacao';
      meta.textContent = `Comunicações totais: ${occ.comunicacoes} · Versão ${occ.versao}`;

      cartao.append(topo, desc, meta);
      container.appendChild(cartao);
    }
  }

  async function registarServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      definirEstadoSync('Service Worker não suportado neste browser.');
      return;
    }

    try {
      registoSW = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      usaBackgroundSync = 'sync' in registoSW;
      definirEstadoSync('Service Worker ativo.');
    } catch (erro) {
      definirEstadoSync(`Falha no registo do Service Worker: ${erro.message}`);
    }
  }

  function configurarEventosSync() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', async (event) => {
        const msg = event.data;
        if (!msg) return;

        if (msg.tipo === 'sincronizado') {
          falhasSeguidas = 0;
          if (timerBackoff) {
            clearTimeout(timerBackoff);
            timerBackoff = null;
          }
          const bannerExpirada = document.getElementById('banner-sessao-expirada');
          if (bannerExpirada) bannerExpirada.hidden = true;
          definirEstadoSync(
            `Sincronizado: ${msg.criadas} criadas, ${msg.reforcadas} reforçadas, ${msg.recusadas} recusadas, ${msg.recebidas} atualizações.`
          );
          await renderizarMinhasComunicacoes();
        } else if (msg.tipo === 'sessao-expirada') {
          falhasSeguidas = 0;
          if (timerBackoff) {
            clearTimeout(timerBackoff);
            timerBackoff = null;
          }
          const bannerExpirada = document.getElementById('banner-sessao-expirada');
          if (bannerExpirada) bannerExpirada.hidden = false;
          definirEstadoSync('Sessão expirada. Entre novamente para concluir a sincronização.');
          await renderizarMinhasComunicacoes();
        } else if (msg.tipo === 'erro-sincronizacao') {
          await renderizarMinhasComunicacoes();
          if (!usaBackgroundSync) {
            agendarNovaTentativaBackoff();
          } else {
            definirEstadoSync(`Sincronização falhou (${msg.erro}). O browser irá tentar novamente.`);
          }
        }
      });
    }

    window.addEventListener('online', () => {
      atualizarEstadoRede();
      carregarSessao();
      pedirSync();
    });

    window.addEventListener('offline', () => {
      atualizarEstadoRede();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && !usaBackgroundSync) {
        pedirSync();
      }
    });

    const btnSync = document.getElementById('btn-sincronizar');
    if (btnSync) {
      btnSync.addEventListener('click', () => {
        pedirSync();
      });
    }

    const btnSair = document.getElementById('btn-sair');
    if (btnSair) {
      btnSair.addEventListener('click', async () => {
        try {
          await fetch('/v1/sessao', { method: 'DELETE', credentials: 'same-origin' });
        } catch (_) {
          // Ignora erro de rede ao sair
        }
        const novaSessao = { autenticado: false };
        await ReportaBD.guardarSessao(novaSessao);
        atualizarInterfaceSessao(novaSessao);
        definirEstadoSync('Sessão terminada. Pendentes e histórico local preservados.');
      });
    }
  }

  window.addEventListener('load', async () => {
    atualizarEstadoRede();
    configurarEventosSync();
    pedirArmazenamentoPersistente();

    const entrouAgora = verificarParametrosAuthUrl();

    if (window.ReportaFormulario) {
      window.ReportaFormulario.inicializarFormulario(async () => {
        await renderizarMinhasComunicacoes();
        await pedirSync();
      });
    }

    await registarServiceWorker();
    await carregarSessao();
    await renderizarMinhasComunicacoes();
    if (navigator.onLine || entrouAgora) {
      await pedirSync();
    }
  });
})();
