// Módulo de sincronização (push da fila de saída e pull incremental), usado pelo Service Worker.

(function (raiz) {
  let sincronizacaoEmCurso = null;

  async function blobParaDataUrl(blob) {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binario = '';
    const bloco = 0x8000;
    for (let i = 0; i < bytes.length; i += bloco) {
      binario += String.fromCharCode(...bytes.subarray(i, i + bloco));
    }
    return `data:${blob.type || 'image/jpeg'};base64,${btoa(binario)}`;
  }

  async function executarSincronizacaoInterno() {
    const cidadao = await ReportaBD.obterOuCriarCidadao();
    const todasPendentes = await ReportaBD.lerPendentesDe(cidadao);
    const pendentesEnviar = todasPendentes.filter((p) => !p.erro);

    let criadas = 0;
    let reforcadas = 0;
    let recusadas = 0;
    let recebidas = 0;
    let porEnviar = pendentesEnviar.length;

    for (const pendente of pendentesEnviar) {
      await ReportaBD.registarTentativa(pendente.idLocal);

      let url = '/v1/ocorrencias';
      let corpo;

      if (pendente.tipo === 'reforco') {
        url = `/v1/ocorrencias/${encodeURIComponent(pendente.ocorrenciaId)}/reforcos`;
        corpo = pendente.comentario ? { comentario: pendente.comentario } : {};
      } else {
        corpo = {
          categoria: pendente.categoria,
          descricao: pendente.descricao,
          localizacao: pendente.localizacao,
        };
        if (pendente.fotografia instanceof Blob) {
          corpo.fotografia = await blobParaDataUrl(pendente.fotografia);
        }
        if (Array.isArray(pendente.recusadas) && pendente.recusadas.length > 0) {
          corpo.recusadas = pendente.recusadas;
        }
      }

      let resposta;
      try {
        resposta = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Cidadao': cidadao,
            'Idempotency-Key': pendente.chaveIdempotencia,
          },
          body: JSON.stringify(corpo),
        });
      } catch (erroRede) {
        const err = new Error(`Falha de rede durante sincronização: ${erroRede.message}`);
        err.transitorio = true;
        err.resumo = { tipo: 'erro', criadas, reforcadas, recusadas, recebidas, porEnviar };
        throw err;
      }

      if (resposta.status === 401) {
        return { tipo: 'nao-autenticado', criadas, reforcadas, recusadas, recebidas, porEnviar };
      }

      if (resposta.status >= 500) {
        const err = new Error(`Servidor indisponível (HTTP ${resposta.status})`);
        err.transitorio = true;
        err.status = resposta.status;
        err.resumo = { tipo: 'erro', criadas, reforcadas, recusadas, recebidas, porEnviar };
        throw err;
      }

      if ([400, 404, 409, 410].includes(resposta.status)) {
        let msgErro = `Erro HTTP ${resposta.status}`;
        try {
          const dadosErro = await resposta.json();
          if (dadosErro && dadosErro.erro) {
            msgErro = `${resposta.status}: ${dadosErro.erro}`;
          }
        } catch (_) {
          // ignora JSON inválido
        }
        await ReportaBD.marcarErro(pendente.idLocal, msgErro);
        recusadas += 1;
        porEnviar -= 1;
        continue;
      }

      if (resposta.status === 200 || resposta.status === 201) {
        const dados = await resposta.json();
        await ReportaBD.confirmarPendente(pendente.idLocal, dados.resultado, dados.ocorrencia);
        if (dados.resultado === 'criada') {
          criadas += 1;
        } else if (dados.resultado === 'reforcada') {
          reforcadas += 1;
        }
        porEnviar -= 1;
      }
    }

    // Pull incremental com cursor
    const cursorAtual = await ReportaBD.obterCursor(cidadao);
    let respostaPull;
    try {
      respostaPull = await fetch(`/v1/ocorrencias/alteracoes?desde=${cursorAtual}`, {
        headers: { 'X-Cidadao': cidadao },
      });
    } catch (erroRede) {
      const err = new Error(`Falha de rede ao obter alterações: ${erroRede.message}`);
      err.transitorio = true;
      err.resumo = { tipo: 'erro', criadas, reforcadas, recusadas, recebidas, porEnviar };
      throw err;
    }

    if (respostaPull.status === 401) {
      return { tipo: 'nao-autenticado', criadas, reforcadas, recusadas, recebidas, porEnviar };
    }

    if (!respostaPull.ok) {
      const err = new Error(`Erro ao obter alterações (HTTP ${respostaPull.status})`);
      err.transitorio = respostaPull.status >= 500;
      err.status = respostaPull.status;
      err.resumo = { tipo: 'erro', criadas, reforcadas, recusadas, recebidas, porEnviar };
      throw err;
    }

    const dadosPull = await respostaPull.json();
    const alteracoes = Array.isArray(dadosPull.alteracoes) ? dadosPull.alteracoes : [];
    const novoCursor = typeof dadosPull.cursor === 'number' ? dadosPull.cursor : cursorAtual;

    await ReportaBD.aplicarAlteracoes(cidadao, alteracoes, novoCursor);
    recebidas = alteracoes.length;

    return {
      tipo: 'sincronizado',
      criadas,
      reforcadas,
      recusadas,
      recebidas,
      porEnviar,
    };
  }

  function executarSincronizacao() {
    if (sincronizacaoEmCurso) {
      return sincronizacaoEmCurso;
    }
    sincronizacaoEmCurso = executarSincronizacaoInterno().finally(() => {
      sincronizacaoEmCurso = null;
    });
    return sincronizacaoEmCurso;
  }

  raiz.executarSincronizacao = executarSincronizacao;
})(typeof self !== 'undefined' ? self : globalThis);
