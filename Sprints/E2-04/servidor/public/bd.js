// Módulo de acesso a IndexedDB (reporta-bd), partilhado pela página e pelo Service Worker.
// Sem referências a window, document ou localStorage.

(function (raiz) {
  const NOME_BD = 'reporta-bd';
  const VERSAO_BD = 1;

  function abrirBD() {
    return new Promise((resolve, reject) => {
      const pedido = indexedDB.open(NOME_BD, VERSAO_BD);

      pedido.onupgradeneeded = (event) => {
        const bd = event.target.result;

        if (!bd.objectStoreNames.contains('ocorrencias')) {
          const lojaOcorrencias = bd.createObjectStore('ocorrencias', { keyPath: 'id' });
          lojaOcorrencias.createIndex('porEstado', 'estado', { unique: false });
        }

        if (!bd.objectStoreNames.contains('pendentes')) {
          const lojaPendentes = bd.createObjectStore('pendentes', {
            keyPath: 'idLocal',
            autoIncrement: true,
          });
          lojaPendentes.createIndex('porCidadao', 'cidadao', { unique: false });
        }

        if (!bd.objectStoreNames.contains('minhas')) {
          const lojaMinhas = bd.createObjectStore('minhas', { keyPath: 'idLocal' });
          lojaMinhas.createIndex('porOcorrencia', 'ocorrenciaId', { unique: false });
        }

        if (!bd.objectStoreNames.contains('meta')) {
          bd.createObjectStore('meta', { keyPath: 'chave' });
        }
      };

      pedido.onsuccess = (event) => resolve(event.target.result);
      pedido.onerror = (event) => reject(event.target.error || new Error('Erro ao abrir IndexedDB'));
    });
  }

  async function executarTransacao(lojas, modo, operacao) {
    const bd = await abrirBD();
    return new Promise((resolve, reject) => {
      const tx = bd.transaction(lojas, modo);
      let resultado;

      tx.oncomplete = () => resolve(resultado);
      tx.onerror = () => reject(tx.error || new Error('Erro na transação IndexedDB'));
      tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada'));

      try {
        operacao(tx, (valor) => {
          resultado = valor;
        });
      } catch (err) {
        try {
          tx.abort();
        } catch (_) {
          // ignora erro ao abortar
        }
        reject(err);
      }
    });
  }

  function obterMeta(chave) {
    return executarTransacao(['meta'], 'readonly', (tx, definirResultado) => {
      const req = tx.objectStore('meta').get(chave);
      req.onsuccess = () => definirResultado(req.result ? req.result.valor : undefined);
    });
  }

  function guardarMeta(chave, valor) {
    return executarTransacao(['meta'], 'readwrite', (tx, definirResultado) => {
      tx.objectStore('meta').put({ chave, valor });
      definirResultado(valor);
    });
  }

  async function obterOuCriarCidadao() {
    const existente = await obterMeta('cidadao');
    if (existente) return existente;
    const novoId = crypto.randomUUID();
    await guardarMeta('cidadao', novoId);
    return novoId;
  }

  function obterCategorias() {
    return obterMeta('categorias');
  }

  function guardarCategorias(categorias) {
    return guardarMeta('categorias', categorias);
  }

  function obterSessaoGuardada() {
    return obterMeta('sessao');
  }

  function guardarSessao(sessao) {
    return guardarMeta('sessao', sessao);
  }

  async function obterCursor(cidadao) {
    const valor = await obterMeta(`cursor:${cidadao}`);
    return typeof valor === 'number' ? valor : 0;
  }

  function acrescentarPendente(dados, cidadao) {
    const tipoIdentidade = dados.tipoIdentidade || (String(cidadao).includes(':') ? 'conta' : 'anonimo');
    const registo = {
      ...dados,
      cidadao,
      tipoIdentidade,
      chaveIdempotencia: crypto.randomUUID(),
      tentativas: 0,
      erro: null,
      criadaEm: new Date().toISOString(),
    };

    return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
      const req = tx.objectStore('pendentes').add(registo);
      req.onsuccess = () => {
        registo.idLocal = req.result;
        definirResultado(registo);
      };
    });
  }

  function lerPendentesDe(cidadao) {
    return executarTransacao(['pendentes'], 'readonly', (tx, definirResultado) => {
      const indice = tx.objectStore('pendentes').index('porCidadao');
      const req = indice.getAll(cidadao);
      req.onsuccess = () => {
        const lista = (req.result || []).sort((a, b) => a.idLocal - b.idLocal);
        definirResultado(lista);
      };
    });
  }

  function lerTodasPendentes() {
    return executarTransacao(['pendentes'], 'readonly', (tx, definirResultado) => {
      const req = tx.objectStore('pendentes').getAll();
      req.onsuccess = () => {
        const lista = (req.result || []).sort((a, b) => a.idLocal - b.idLocal);
        definirResultado(lista);
      };
    });
  }

  function registarTentativa(idLocal) {
    return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
      const loja = tx.objectStore('pendentes');
      const req = loja.get(idLocal);
      req.onsuccess = () => {
        const pendente = req.result;
        if (!pendente) {
          definirResultado(null);
          return;
        }
        pendente.tentativas = (pendente.tentativas || 0) + 1;
        pendente.ultimaTentativaEm = new Date().toISOString();
        loja.put(pendente);
        definirResultado(pendente);
      };
    });
  }

  function marcarErro(idLocal, mensagem) {
    return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
      const loja = tx.objectStore('pendentes');
      const req = loja.get(idLocal);
      req.onsuccess = () => {
        const pendente = req.result;
        if (!pendente) {
          definirResultado(null);
          return;
        }
        pendente.erro = mensagem;
        loja.put(pendente);
        definirResultado(pendente);
      };
    });
  }

  function apagarPendente(idLocal) {
    return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
      tx.objectStore('pendentes').delete(idLocal);
      definirResultado(true);
    });
  }

  function confirmarPendente(idLocal, resultado, ocorrencia) {
    return executarTransacao(['pendentes', 'minhas', 'ocorrencias'], 'readwrite', (tx, definirResultado) => {
      const lojaPendentes = tx.objectStore('pendentes');
      const lojaMinhas = tx.objectStore('minhas');
      const lojaOcorrencias = tx.objectStore('ocorrencias');

      const req = lojaPendentes.get(idLocal);
      req.onsuccess = () => {
        const pendente = req.result;
        lojaPendentes.delete(idLocal);

        lojaMinhas.put({
          idLocal,
          cidadao: pendente ? pendente.cidadao : null,
          ocorrenciaId: ocorrencia.id,
          resultado,
          tipoOriginal: pendente ? pendente.tipo : 'ocorrencia',
          descricaoOriginal: pendente ? pendente.descricao : ocorrencia.descricao,
          comunicadaEm: pendente ? pendente.criadaEm : ocorrencia.criadaEm,
          confirmadaEm: new Date().toISOString(),
        });

        lojaOcorrencias.put(ocorrencia);
        definirResultado({ idLocal, resultado, ocorrencia });
      };
    });
  }

  function aplicarAlteracoes(cidadao, alteracoes, cursor) {
    return executarTransacao(['ocorrencias', 'meta'], 'readwrite', (tx, definirResultado) => {
      const lojaOcorrencias = tx.objectStore('ocorrencias');
      const lojaMeta = tx.objectStore('meta');

      if (Array.isArray(alteracoes)) {
        for (const occ of alteracoes) {
          lojaOcorrencias.put(occ);
        }
      }

      lojaMeta.put({ chave: `cursor:${cidadao}`, valor: cursor });
      definirResultado({ recebidas: Array.isArray(alteracoes) ? alteracoes.length : 0, cursor });
    });
  }

  function lerMinhas(cidadao) {
    return executarTransacao(['minhas'], 'readonly', (tx, definirResultado) => {
      const req = tx.objectStore('minhas').getAll();
      req.onsuccess = () => {
        const todas = req.result || [];
        const filtradas = cidadao ? todas.filter((m) => !m.cidadao || m.cidadao === cidadao) : todas;
        definirResultado(filtradas.sort((a, b) => b.idLocal - a.idLocal));
      };
    });
  }

  function lerTodasOcorrencias() {
    return executarTransacao(['ocorrencias'], 'readonly', (tx, definirResultado) => {
      const req = tx.objectStore('ocorrencias').getAll();
      req.onsuccess = () => definirResultado(req.result || []);
    });
  }

  raiz.ReportaBD = {
    abrirBD,
    obterMeta,
    guardarMeta,
    obterOuCriarCidadao,
    obterCategorias,
    guardarCategorias,
    obterSessaoGuardada,
    guardarSessao,
    obterCursor,
    acrescentarPendente,
    lerPendentesDe,
    lerTodasPendentes,
    registarTentativa,
    marcarErro,
    apagarPendente,
    confirmarPendente,
    aplicarAlteracoes,
    lerMinhas,
    lerTodasOcorrencias,
  };
})(typeof self !== 'undefined' ? self : globalThis);
