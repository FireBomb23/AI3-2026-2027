// Módulo do formulário de ocorrências (fotografia, localização, mapa e ocorrências candidatas)

(function () {
  const CATEGORIAS_OMISSAO = [
    { codigo: 'buraco', nome: 'Buraco na via', exemplos: 'buraco, abatimento do pavimento, tampa de esgoto solta', raio: 15 },
    { codigo: 'semaforo', nome: 'Semáforo avariado', exemplos: 'semáforo apagado, intermitente ou fora de tempo', raio: 40 },
    { codigo: 'iluminacao', nome: 'Iluminação pública', exemplos: 'candeeiro apagado ou intermitente', raio: 20 },
    { codigo: 'sinalizacao', nome: 'Sinalização de trânsito', exemplos: 'sinal caído, rodado ou ilegível', raio: 20 },
    { codigo: 'outro', nome: 'Outro problema', exemplos: 'qualquer outro problema na via pública', raio: 10 },
  ];

  const MAX_BYTES_FOTO = 300 * 1024;
  const TIMEOUT_SEMELHANTES_MS = 3000;

  let categorias = [...CATEGORIAS_OMISSAO];
  let blobFotografia = null;
  let urlPreviewFoto = null;
  let mapaLeaflet = null;
  let marcadorMapa = null;
  let callbackPendenteCriada = null;

  function obterCategoriaSelecionada() {
    const select = document.getElementById('campo-categoria');
    const codigo = select ? select.value : 'buraco';
    return categorias.find((c) => c.codigo === codigo) || categorias[0];
  }

  function preencherSelectCategorias() {
    const select = document.getElementById('campo-categoria');
    if (!select) return;
    const valorAtual = select.value;
    select.innerHTML = '';
    for (const cat of categorias) {
      const opt = document.createElement('option');
      opt.value = cat.codigo;
      opt.textContent = `${cat.nome} (raio ${cat.raio} m)`;
      select.appendChild(opt);
    }
    if (valorAtual && categorias.some((c) => c.codigo === valorAtual)) {
      select.value = valorAtual;
    }
    atualizarAjudaCategoria();
    verificarPrecisao();
  }

  function atualizarAjudaCategoria() {
    const ajuda = document.getElementById('ajuda-categoria');
    const cat = obterCategoriaSelecionada();
    if (ajuda && cat) {
      ajuda.textContent = `Exemplos: ${cat.exemplos}. Raio de deteção: ${cat.raio} m.`;
    }
  }

  async function carregarCategorias() {
    preencherSelectCategorias();

    try {
      const guardadas = await ReportaBD.obterCategorias();
      if (Array.isArray(guardadas) && guardadas.length > 0) {
        categorias = guardadas;
        preencherSelectCategorias();
      }
    } catch (_) {
      // Usa categorias por omissão se IndexedDB falhar
    }

    if (navigator.onLine) {
      try {
        const resp = await fetch('/v1/categorias');
        if (resp.ok) {
          const lista = await resp.json();
          if (Array.isArray(lista) && lista.length > 0) {
            categorias = lista;
            await ReportaBD.guardarCategorias(lista);
            preencherSelectCategorias();
          }
        }
      } catch (_) {
        // Usa categorias em cache/omissão
      }
    }
  }

  function verificarPrecisao() {
    const aviso = document.getElementById('aviso-precisao');
    const inputPrecisao = document.getElementById('campo-precisao');
    if (!aviso || !inputPrecisao) return;

    const precisao = Number(inputPrecisao.value);
    const cat = obterCategoriaSelecionada();
    if (!isNaN(precisao) && cat && precisao > cat.raio) {
      aviso.textContent = `Atenção: precisão do GPS (±${Math.round(precisao)} m) é pior do que o raio da categoria (${cat.raio} m). Pode ajustar o ponto no mapa.`;
      aviso.hidden = false;
    } else {
      aviso.hidden = true;
    }
  }

  function atualizarMapaComCoordenadas(lat, lng) {
    if (!mapaLeaflet || !marcadorMapa) return;
    if (!isNaN(lat) && !isNaN(lng)) {
      marcadorMapa.setLatLng([lat, lng]);
      mapaLeaflet.setView([lat, lng], Math.max(mapaLeaflet.getZoom(), 16));
    }
  }

  function inicializarOuAtualizarMapa() {
    const container = document.getElementById('mapa-container');
    const msgIndisponivel = document.getElementById('mapa-indisponivel');
    if (!container || !msgIndisponivel) return;

    if (!navigator.onLine || typeof window.L === 'undefined') {
      if (mapaLeaflet) {
        mapaLeaflet.remove();
        mapaLeaflet = null;
        marcadorMapa = null;
      }
      msgIndisponivel.hidden = false;
      return;
    }

    msgIndisponivel.hidden = true;
    if (mapaLeaflet) return;

    const inputLat = document.getElementById('campo-lat');
    const inputLng = document.getElementById('campo-lng');
    const latInicial = Number(inputLat.value) || 40.6566;
    const lngInicial = Number(inputLng.value) || -7.9125;

    mapaLeaflet = L.map(container).setView([latInicial, lngInicial], 16);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19,
    }).addTo(mapaLeaflet);

    marcadorMapa = L.marker([latInicial, lngInicial], { draggable: true }).addTo(mapaLeaflet);

    const definirPonto = (lat, lng) => {
      inputLat.value = lat.toFixed(6);
      inputLng.value = lng.toFixed(6);
      document.getElementById('campo-precisao').value = '5';
      document.getElementById('estado-localizacao').textContent = `Localização ajustada manualmente (${lat.toFixed(5)}, ${lng.toFixed(5)}).`;
      verificarPrecisao();
    };

    marcadorMapa.on('dragend', () => {
      const pos = marcadorMapa.getLatLng();
      definirPonto(pos.lat, pos.lng);
    });

    mapaLeaflet.on('click', (e) => {
      marcadorMapa.setLatLng(e.latlng);
      definirPonto(e.latlng.lat, e.latlng.lng);
    });
  }

  function obterLocalizacaoGPS() {
    const estadoLoc = document.getElementById('estado-localizacao');
    const inputLat = document.getElementById('campo-lat');
    const inputLng = document.getElementById('campo-lng');
    const inputPrecisao = document.getElementById('campo-precisao');

    if (!('geolocation' in navigator)) {
      estadoLoc.textContent = 'Geolocalização não suportada. Introduza as coordenadas manualmente.';
      return;
    }

    estadoLoc.textContent = 'A obter localização GPS de alta precisão…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const precisao = Math.round(pos.coords.accuracy || 0);
        inputLat.value = lat.toFixed(6);
        inputLng.value = lng.toFixed(6);
        inputPrecisao.value = String(precisao);
        estadoLoc.textContent = `GPS obtido: ${lat.toFixed(5)}, ${lng.toFixed(5)} (precisão ±${precisao} m).`;
        verificarPrecisao();
        atualizarMapaComCoordenadas(lat, lng);
      },
      (err) => {
        if (!inputLat.value || !inputLng.value) {
          inputLat.value = '40.656600';
          inputLng.value = '-7.912500';
          inputPrecisao.value = '15';
        }
        estadoLoc.textContent = `Não foi possível obter GPS (${err.message}). Pode editar as coordenadas manualmente.`;
        verificarPrecisao();
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  }

  function canvasParaBlob(canvas, qualidade) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', qualidade);
    });
  }

  async function comprimirFotografia(ficheiro) {
    const imagem = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(ficheiro);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Não foi possível ler a imagem selecionada.'));
      };
      img.src = url;
    });

    const maxDim = 1280;
    let largura = imagem.naturalWidth || imagem.width;
    let altura = imagem.naturalHeight || imagem.height;
    if (largura > maxDim || altura > maxDim) {
      const fator = Math.min(maxDim / largura, maxDim / altura);
      largura = Math.max(1, Math.round(largura * fator));
      altura = Math.max(1, Math.round(altura * fator));
    }

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    for (let tentativaDim = 0; tentativaDim < 4; tentativaDim += 1) {
      canvas.width = largura;
      canvas.height = altura;
      ctx.clearRect(0, 0, largura, altura);
      ctx.drawImage(imagem, 0, 0, largura, altura);

      for (let qualidade = 0.85; qualidade >= 0.3; qualidade -= 0.15) {
        const blob = await canvasParaBlob(canvas, Number(qualidade.toFixed(2)));
        if (blob && blob.size <= MAX_BYTES_FOTO) {
          return blob;
        }
      }

      largura = Math.max(160, Math.round(largura * 0.7));
      altura = Math.max(160, Math.round(altura * 0.7));
    }

    throw new Error('A fotografia continua acima de 300 KB mesmo após compressão.');
  }

  function limparFotografia() {
    blobFotografia = null;
    if (urlPreviewFoto) {
      URL.revokeObjectURL(urlPreviewFoto);
      urlPreviewFoto = null;
    }
    const inputFoto = document.getElementById('campo-fotografia');
    const preview = document.getElementById('preview-fotografia');
    if (inputFoto) inputFoto.value = '';
    if (preview) preview.hidden = true;
  }

  function mostrarErroFormulario(mensagem) {
    const el = document.getElementById('erro-formulario');
    if (!el) return;
    if (!mensagem) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.textContent = mensagem;
      el.hidden = false;
    }
  }

  async function gravarPendenteEIniciarSync(dadosPendente) {
    const sessao = await ReportaBD.obterSessaoGuardada();
    const autenticado = Boolean(sessao && sessao.autenticado && sessao.identidade);
    const cidadao = autenticado ? sessao.identidade : await ReportaBD.obterOuCriarCidadao();
    const tipoIdentidade = autenticado ? 'conta' : 'anonimo';

    await ReportaBD.acrescentarPendente({ ...dadosPendente, tipoIdentidade }, cidadao);

    document.getElementById('painel-candidatas').hidden = true;
    document.getElementById('lista-candidatas').innerHTML = '';
    document.getElementById('campo-descricao').value = '';
    document.getElementById('contador-descricao').textContent = '0 / 500 caracteres';
    limparFotografia();

    if (typeof callbackPendenteCriada === 'function') {
      await callbackPendenteCriada();
    }
  }

  function renderizarCandidatas(candidatas, dadosBase) {
    const painel = document.getElementById('painel-candidatas');
    const lista = document.getElementById('lista-candidatas');
    lista.innerHTML = '';
    painel.hidden = false;

    const recusadas = [];
    let indiceAtual = 0;

    function mostrarAtual() {
      lista.innerHTML = '';
      if (indiceAtual >= candidatas.length) {
        gravarPendenteEIniciarSync({
          tipo: 'ocorrencia',
          ...dadosBase,
          recusadas,
        });
        return;
      }

      const item = candidatas[indiceAtual];
      const occ = item.ocorrencia;
      const cat = categorias.find((c) => c.codigo === occ.categoria);
      const nomeCat = cat ? cat.nome : occ.categoria;

      const cartao = document.createElement('div');
      cartao.className = 'item-candidata';

      const topo = document.createElement('div');
      topo.className = 'item-candidata-topo';
      const titulo = document.createElement('strong');
      titulo.textContent = `${nomeCat} · a ${item.distancia} m`;
      const selo = document.createElement('span');
      selo.className = 'selo selo-info';
      selo.textContent = `${occ.comunicacoes} ${occ.comunicacoes === 1 ? 'comunicação' : 'comunicações'}`;
      topo.append(titulo, selo);

      const desc = document.createElement('p');
      desc.textContent = occ.descricao;

      cartao.append(topo, desc);

      if (occ.temFotografia) {
        const img = document.createElement('img');
        img.src = `/v1/ocorrencias/${encodeURIComponent(occ.id)}/fotografia`;
        img.alt = 'Fotografia da ocorrência candidata';
        cartao.appendChild(img);
      }

      const acoes = document.createElement('div');
      acoes.className = 'acoes-candidata';

      const btnSim = document.createElement('button');
      btnSim.type = 'button';
      btnSim.className = 'btn btn-confirmar';
      btnSim.textContent = 'É esta';
      btnSim.addEventListener('click', () => {
        gravarPendenteEIniciarSync({
          tipo: 'reforco',
          ocorrenciaId: occ.id,
          categoria: occ.categoria,
          descricao: occ.descricao,
        });
      });

      const btnNao = document.createElement('button');
      btnNao.type = 'button';
      btnNao.className = 'btn btn-recusar';
      btnNao.textContent = 'É outra';
      btnNao.addEventListener('click', () => {
        recusadas.push(occ.id);
        indiceAtual += 1;
        mostrarAtual();
      });

      acoes.append(btnSim, btnNao);
      cartao.appendChild(acoes);
      lista.appendChild(cartao);
    }

    mostrarAtual();
  }

  async function procurarCandidatasComTimeout(categoria, lat, lng) {
    const controller = new AbortController();
    const temporizador = setTimeout(() => controller.abort(), TIMEOUT_SEMELHANTES_MS);
    try {
      const url = `/v1/ocorrencias/semelhantes?categoria=${encodeURIComponent(categoria)}&lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`;
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) return [];
      const dados = await resp.json();
      return Array.isArray(dados.candidatas) ? dados.candidatas : [];
    } catch (_) {
      return [];
    } finally {
      clearTimeout(temporizador);
    }
  }

  async function aoSubmeterFormulario(event) {
    event.preventDefault();
    mostrarErroFormulario('');

    const categoria = document.getElementById('campo-categoria').value;
    const descricao = document.getElementById('campo-descricao').value.trim();
    const lat = Number(document.getElementById('campo-lat').value);
    const lng = Number(document.getElementById('campo-lng').value);
    const precisao = Number(document.getElementById('campo-precisao').value) || 0;

    if (!categoria) {
      mostrarErroFormulario('Selecione uma categoria.');
      return;
    }
    if (descricao.length < 10 || descricao.length > 500) {
      mostrarErroFormulario('A descrição deve ter entre 10 e 500 caracteres.');
      return;
    }
    if (isNaN(lat) || lat < -90 || lat > 90 || isNaN(lng) || lng < -180 || lng > 180) {
      mostrarErroFormulario('Indique uma localização válida (latitude e longitude).');
      return;
    }

    const dadosBase = {
      categoria,
      descricao,
      localizacao: { lat, lng, precisao: Math.max(0, precisao) },
      fotografia: blobFotografia,
    };

    const btnSubmeter = document.getElementById('btn-submeter');
    btnSubmeter.disabled = true;

    try {
      if (navigator.onLine) {
        const candidatas = await procurarCandidatasComTimeout(categoria, lat, lng);
        if (candidatas.length > 0) {
          renderizarCandidatas(candidatas, dadosBase);
          return;
        }
      }

      await gravarPendenteEIniciarSync({
        tipo: 'ocorrencia',
        ...dadosBase,
        recusadas: [],
      });
    } finally {
      btnSubmeter.disabled = false;
    }
  }

  function preencherComoNova(categoria, descricao) {
    const select = document.getElementById('campo-categoria');
    const textarea = document.getElementById('campo-descricao');
    const contador = document.getElementById('contador-descricao');
    if (select && categoria) {
      select.value = categoria;
      atualizarAjudaCategoria();
    }
    if (textarea && descricao) {
      textarea.value = descricao;
      contador.textContent = `${descricao.length} / 500 caracteres`;
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function inicializarFormulario(onPendenteCriada) {
    callbackPendenteCriada = onPendenteCriada;

    const selectCat = document.getElementById('campo-categoria');
    const textareaDesc = document.getElementById('campo-descricao');
    const contadorDesc = document.getElementById('contador-descricao');
    const inputFoto = document.getElementById('campo-fotografia');
    const btnRemoverFoto = document.getElementById('btn-remover-foto');
    const btnGps = document.getElementById('btn-obter-gps');
    const inputLat = document.getElementById('campo-lat');
    const inputLng = document.getElementById('campo-lng');
    const inputPrecisao = document.getElementById('campo-precisao');
    const form = document.getElementById('form-ocorrencia');

    selectCat.addEventListener('change', () => {
      atualizarAjudaCategoria();
      verificarPrecisao();
    });

    textareaDesc.addEventListener('input', () => {
      contadorDesc.textContent = `${textareaDesc.value.length} / 500 caracteres`;
    });

    inputFoto.addEventListener('change', async () => {
      mostrarErroFormulario('');
      const ficheiro = inputFoto.files && inputFoto.files[0];
      if (!ficheiro) {
        limparFotografia();
        return;
      }

      try {
        blobFotografia = await comprimirFotografia(ficheiro);
        if (urlPreviewFoto) URL.revokeObjectURL(urlPreviewFoto);
        urlPreviewFoto = URL.createObjectURL(blobFotografia);
        document.getElementById('img-fotografia').src = urlPreviewFoto;
        document.getElementById('tamanho-fotografia').textContent = `${Math.round(blobFotografia.size / 1024)} KB (JPEG)`;
        document.getElementById('preview-fotografia').hidden = false;
      } catch (err) {
        limparFotografia();
        mostrarErroFormulario(err.message);
      }
    });

    btnRemoverFoto.addEventListener('click', limparFotografia);
    btnGps.addEventListener('click', obterLocalizacaoGPS);
    inputPrecisao.addEventListener('input', verificarPrecisao);

    const sincronizarMapa = () => {
      atualizarMapaComCoordenadas(Number(inputLat.value), Number(inputLng.value));
    };
    inputLat.addEventListener('change', sincronizarMapa);
    inputLng.addEventListener('change', sincronizarMapa);

    form.addEventListener('submit', aoSubmeterFormulario);

    window.addEventListener('online', inicializarOuAtualizarMapa);
    window.addEventListener('offline', inicializarOuAtualizarMapa);

    carregarCategorias();
    obterLocalizacaoGPS();
    inicializarOuAtualizarMapa();
  }

  window.ReportaFormulario = {
    inicializarFormulario,
    preencherComoNova,
    obterNomeCategoria: (codigo) => {
      const cat = categorias.find((c) => c.codigo === codigo);
      return cat ? cat.nome : codigo;
    },
  };
})();
