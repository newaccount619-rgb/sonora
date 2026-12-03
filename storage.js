/**
 * Sonora storage — IndexedDB wrapper for books.
 * Books survive closing Safari because IndexedDB is persistent on iOS.
 *
 * Book record shape:
 *   {
 *     id:       string (uuid-ish),
 *     title:    string,
 *     format:   'txt' | 'epub',
 *     size:     number (characters in content),
 *     addedAt:  number (ms since epoch),
 *     content:  string (plain text for Step 1; richer later)
 *   }
 */
const Storage = (() => {
  const DB_NAME = 'sonora';
  const DB_VERSION = 1;
  const STORE = 'books';

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('addedAt', 'addedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDB().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      Promise.resolve(fn(store)).then(r => { result = r; }).catch(reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    }));
  }

  function makeId() {
    return 'bk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  return {
    async addBook({ title, format, content }) {
      const book = {
        id: makeId(),
        title,
        format,
        size: content.length,
        addedAt: Date.now(),
        content,
      };
      await tx('readwrite', store => store.put(book));
      return book;
    },

    async listBooks() {
      return tx('readonly', store => new Promise((resolve, reject) => {
        const req = store.getAll();
        req.onsuccess = () => {
          const books = req.result || [];
          // Newest first.
          books.sort((a, b) => b.addedAt - a.addedAt);
          resolve(books);
        };
        req.onerror = () => reject(req.error);
      }));
    },

    async getBook(id) {
      return tx('readonly', store => new Promise((resolve, reject) => {
        const req = store.get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      }));
    },

    async deleteBook(id) {
      await tx('readwrite', store => store.delete(id));
    },
  };
})();
