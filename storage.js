/**
 * Sonora storage — IndexedDB wrapper for books + bookmarks.
 *
 * Book record (Step 1.6):
 *   { id, title, format, size, addedAt, content,
 *     chapters: [{title, paraIndex}],
 *     coverDataUrl: string|null }
 *
 * Bookmark:
 *   { id, bookId, paraIndex, snippet, name, addedAt }
 */
const Storage = (() => {
  const DB_NAME = 'sonora';
  const DB_VERSION = 2;
  const BOOKS = 'books';
  const BOOKMARKS = 'bookmarks';
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(BOOKS)) {
          const s = db.createObjectStore(BOOKS, { keyPath: 'id' });
          s.createIndex('addedAt', 'addedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(BOOKMARKS)) {
          const bm = db.createObjectStore(BOOKMARKS, { keyPath: 'id' });
          bm.createIndex('bookId', 'bookId', { unique: false });
          bm.createIndex('addedAt', 'addedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(storeName, mode, fn) {
    return openDB().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(storeName, mode);
      const store = t.objectStore(storeName);
      let result;
      Promise.resolve(fn(store)).then(r => { result = r; }).catch(reject);
      t.oncomplete = () => resolve(result);
      t.onerror    = () => reject(t.error);
      t.onabort    = () => reject(t.error);
    }));
  }

  function makeId(prefix) {
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  return {
    // ---------- Books ----------
    async addBook({ title, format, content, chapters = [], coverDataUrl = null }) {
      const book = {
        id: makeId('bk'),
        title, format,
        size: content.length,
        addedAt: Date.now(),
        content,
        chapters,
        coverDataUrl,
      };
      await tx(BOOKS, 'readwrite', s => s.put(book));
      return book;
    },

    async listBooks() {
      return tx(BOOKS, 'readonly', s => new Promise((resolve, reject) => {
        const req = s.getAll();
        req.onsuccess = () => {
          const items = req.result || [];
          items.sort((a, b) => b.addedAt - a.addedAt);
          resolve(items);
        };
        req.onerror = () => reject(req.error);
      }));
    },

    async getBook(id) {
      return tx(BOOKS, 'readonly', s => new Promise((resolve, reject) => {
        const req = s.get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => reject(req.error);
      }));
    },

    async deleteBook(id) {
      await tx(BOOKS, 'readwrite', s => s.delete(id));
      const bms = await this.listBookmarks(id);
      for (const bm of bms) await this.deleteBookmark(bm.id);
    },

    // ---------- Bookmarks ----------
    async addBookmark({ bookId, paraIndex, snippet, name }) {
      const bm = {
        id: makeId('bm'),
        bookId, paraIndex, snippet, name,
        addedAt: Date.now(),
      };
      await tx(BOOKMARKS, 'readwrite', s => s.put(bm));
      return bm;
    },

    async listBookmarks(bookId) {
      return tx(BOOKMARKS, 'readonly', s => new Promise((resolve, reject) => {
        const req = s.index('bookId').getAll(bookId);
        req.onsuccess = () => {
          const items = req.result || [];
          items.sort((a, b) => a.paraIndex - b.paraIndex);
          resolve(items);
        };
        req.onerror = () => reject(req.error);
      }));
    },

    async deleteBookmark(id) {
      await tx(BOOKMARKS, 'readwrite', s => s.delete(id));
    },

    // ---------- Reading position (per-book) ----------
    posKey(bookId) { return `sonora:pos:${bookId}`; },
    savePosition(bookId, pos) {
      try { localStorage.setItem(this.posKey(bookId), JSON.stringify({
        sentenceIdx: pos.sentenceIdx|0,
        chapterIndex: pos.chapterIndex|0,
        totalSentences: pos.totalSentences|0,
        savedAt: Date.now(),
      })); } catch {}
    },
    getPosition(bookId) {
      try { return JSON.parse(localStorage.getItem(this.posKey(bookId)) || 'null'); }
      catch { return null; }
    },
    clearPosition(bookId) {
      try { localStorage.removeItem(this.posKey(bookId)); } catch {}
    },

    // ---------- Storage usage ----------
    async getBookSizeBytes(bookId) {
      const b = await this.getBook(bookId);
      if (!b) return 0;
      // UTF-16 approximation + cover size
      const textBytes = (b.content || '').length * 2;
      let coverBytes = 0;
      if (b.coverDataUrl) {
        // data URL = header + base64 payload
        const m = /base64,(.*)$/.exec(b.coverDataUrl);
        if (m) coverBytes = Math.round((m[1].length * 3) / 4);
      }
      return textBytes + coverBytes;
    },
  };
})();
