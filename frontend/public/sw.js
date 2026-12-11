// Pass-through Service Worker solely for PWA Web Share Target (/share-target).
// Does NOT cache HTML, assets, API calls, WebSockets, SSE, or SEO pages.

const SHARE_DB_NAME = 'clip-share-target'
const SHARE_STORE_NAME = 'incoming'
const SHARE_KEY = 'latest'

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function storeSharedPayload(payload) {
  const db = await openShareDb()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE_NAME, 'readwrite')
      tx.objectStore(SHARE_STORE_NAME).put(payload, SHARE_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'POST') return

  let pathname = ''
  try {
    pathname = new URL(event.request.url).pathname
  } catch {
    return
  }
  if (pathname !== '/share-target') return

  event.respondWith(
    (async () => {
      try {
        const formData = await event.request.formData()
        const rawFiles = formData.getAll('files')
        const files = rawFiles.filter((item) => item instanceof File && item.name)
        const title = String(formData.get('title') || '').trim()
        const text = String(formData.get('text') || '').trim()
        const url = String(formData.get('url') || '').trim()

        await storeSharedPayload({
          createdAt: Date.now(),
          title,
          text,
          url,
          files,
        })
        return Response.redirect('/?shared=1', 303)
      } catch {
        return Response.redirect('/?shared=err', 303)
      }
    })(),
  )
})
