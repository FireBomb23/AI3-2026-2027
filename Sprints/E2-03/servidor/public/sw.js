importScripts('/bd.js', '/sincronizacao.js');

const CACHE_INTERFACE = 'interface-v1';
const FICHEIROS_INTERFACE = [
  '/',
  '/index.html',
  '/estilos.css',
  '/app.js',
  '/bd.js',
  '/formulario.js',
  '/manifest.webmanifest',
  '/icones/icone-192.png',
  '/icones/icone-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_INTERFACE).then((cache) => cache.addAll(FICHEIROS_INTERFACE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((nomes) =>
        Promise.all(
          nomes
            .filter((nome) => nome !== CACHE_INTERFACE)
            .map((nome) => caches.delete(nome))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Pedidos à API (/v1/) nunca passam pela Cache API
  if (url.origin === self.location.origin && url.pathname.startsWith('/v1/')) {
    return;
  }

  // Mosaicos de mapa e recursos externos usam network-only
  if (url.origin !== self.location.origin) {
    return;
  }

  // Interface estática: cache-first
  event.respondWith(
    caches.match(request).then((respostaCache) => {
      if (respostaCache) return respostaCache;
      if (request.mode === 'navigate') {
        return caches.match('/index.html').then((idx) => idx || fetch(request));
      }
      return fetch(request);
    })
  );
});

async function notificarPaginas(mensagem) {
  const clientes = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const cliente of clientes) {
    cliente.postMessage(mensagem);
  }
}

async function correrSincronizacaoENotificar() {
  try {
    const resultado = await self.executarSincronizacao();
    await notificarPaginas(resultado);
    return resultado;
  } catch (err) {
    await notificarPaginas({
      tipo: 'erro-sincronizacao',
      erro: err.message,
      ...(err.resumo || {}),
    });
    throw err;
  }
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'sincronizar-reporta') {
    event.waitUntil(correrSincronizacaoENotificar());
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.tipo === 'sincronizar') {
    event.waitUntil(
      correrSincronizacaoENotificar().catch(() => {
        // Erros transitórios já foram comunicados às páginas via postMessage
      })
    );
  }
});
