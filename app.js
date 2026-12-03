/**
 * Sonora — Step 1.5: visual refresh + bookmarks.
 */
(function () {
  const $ = (sel) => document.querySelector(sel);

  // ---- Elements ----
  const libraryView   = $('#library-view');
  const readerView    = $('#reader-view');
  const bookList      = $('#book-list');
  const emptyState    = $('#empty-state');
  const status        = $('#library-status');
  const fileInput     = $('#file-input');
  const readerTitle   = $('#reader-title');
  const readerContent = $('#reader-content');
  const backBtn       = $('#back-btn');
  const bookmarkBtn   = $('#bookmark-btn');
  const bookmarkIcon  = $('#bookmark-icon');
  const viewBookmarksBtn = $('#view-bookmarks-btn');
  const bookmarkCount = $('#bookmark-count');
  const readerDock    = document.querySelector('.reader-dock');
  const sheet         = $('#bookmarks-sheet');
  const sheetBackdrop = $('#sheet-backdrop');
  const closeSheetBtn = $('#close-sheet-btn');
  const bookmarksList = $('#bookmarks-list');
  const bookmarksEmpty = $('#bookmarks-empty');
  const toast         = $('#toast');

  // ---- Reader state ----
  let currentBook = null;
  let currentParagraphs = [];   // array of strings
  let paragraphEls = [];        // DOM refs
  let currentBookmarks = [];

  // ---- View routing ----
  function showLibrary() {
    readerView.hidden = true;
    libraryView.hidden = false;
    currentBook = null;
    currentParagraphs = [];
    paragraphEls = [];
    currentBookmarks = [];
    window.scrollTo(0, 0);
    renderLibrary();
  }

  async function showReader(book) {
    libraryView.hidden = true;
    readerView.hidden = false;
    currentBook = book;
    readerTitle.textContent = book.title;

    // Split into paragraphs and render.
    currentParagraphs = book.content.split(/\n{2,}/).map(p => p.replace(/\n/g, ' ').trim()).filter(Boolean);
    readerContent.innerHTML = '';
    paragraphEls = [];
    currentParagraphs.forEach((text, idx) => {
      // Treat a short, title-cased or "Chapter N" line as a heading.
      const isHeading =
        /^chapter\s+\d+/i.test(text) ||
        (text.length < 60 && /^[A-Z][A-Za-z0-9 .,:;!?'"\-–—]{0,59}$/.test(text) && !/[.!?]$/.test(text));
      const el = document.createElement(isHeading ? 'h2' : 'p');
      el.textContent = text;
      el.dataset.paraIndex = String(idx);
      readerContent.appendChild(el);
      paragraphEls.push(el);
    });

    window.scrollTo(0, 0);
    currentBookmarks = await Storage.listBookmarks(book.id);
    updateBookmarkChip();
  }

  backBtn.addEventListener('click', showLibrary);

  // ---- Library rendering ----
  async function renderLibrary() {
    const books = await Storage.listBooks();
    bookList.innerHTML = '';
    emptyState.hidden = books.length > 0;
    for (const book of books) {
      const li = document.createElement('li');
      li.className = 'book-item';
      li.setAttribute('role', 'button');
      li.tabIndex = 0;

      const cover = document.createElement('div');
      cover.className = 'book-cover';
      cover.textContent = book.title.charAt(0).toUpperCase() || '·';

      const info = document.createElement('div');
      info.className = 'book-info';
      const t = document.createElement('p');
      t.className = 'book-title';
      t.textContent = book.title;
      const m = document.createElement('p');
      m.className = 'book-meta';
      m.textContent = `${book.format.toUpperCase()} · ${formatSize(book.size)} · ${formatDate(book.addedAt)}`;
      info.appendChild(t);
      info.appendChild(m);

      const del = document.createElement('button');
      del.className = 'book-delete';
      del.setAttribute('aria-label', `Delete ${book.title}`);
      del.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="3 6 5 6 21 6"/>
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
        <path d="M10 11v6"/><path d="M14 11v6"/>
        <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>
      </svg>`;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm(`Delete "${book.title}" and its bookmarks?`)) {
          await Storage.deleteBook(book.id);
          renderLibrary();
        }
      });

      li.appendChild(cover);
      li.appendChild(info);
      li.appendChild(del);

      const open = async () => {
        const fresh = await Storage.getBook(book.id);
        if (fresh) showReader(fresh);
      };
      li.addEventListener('click', open);
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });

      bookList.appendChild(li);
    }
  }

  function formatSize(chars) {
    if (chars < 1000) return `${chars} chars`;
    if (chars < 100000) return `${(chars / 1000).toFixed(1)}k chars`;
    return `${Math.round(chars / 1000)}k chars`;
  }
  function formatDate(ms) {
    const d = new Date(ms);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return 'today';
    const diffDays = Math.round((today - d) / (1000 * 60 * 60 * 24));
    if (diffDays === 1) return 'yesterday';
    if (diffDays < 7) return `${diffDays} days ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // ---- Status / Toast ----
  let statusTimer = null;
  function setStatus(msg, kind = '') {
    status.textContent = msg || '';
    status.className = 'status' + (kind ? ' ' + kind : '');
    clearTimeout(statusTimer);
    if (msg && kind !== 'error') {
      statusTimer = setTimeout(() => {
        if (status.textContent === msg) {
          status.textContent = '';
          status.className = 'status';
        }
      }, 4000);
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    toast.textContent = msg;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2200);
  }

  // ---- File intake (unchanged logic) ----
  fileInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    for (const file of files) {
      try {
        setStatus(`Reading "${file.name}"…`);
        const book = await ingestFile(file);
        if (book) setStatus(`Added "${book.title}".`, 'success');
      } catch (err) {
        console.error(err);
        setStatus(`Could not add "${file.name}": ${err.message}`, 'error');
      }
    }
    renderLibrary();
  });

  async function ingestFile(file) {
    const name = file.name || 'Untitled';
    const lower = name.toLowerCase();
    if (lower.endsWith('.txt') || file.type === 'text/plain') {
      const content = await file.text();
      return Storage.addBook({ title: stripExt(name), format: 'txt', content });
    }
    if (lower.endsWith('.epub') || file.type === 'application/epub+zip') {
      const { title, content } = await EpubParser.parse(file);
      if (!content.trim()) throw new Error('EPUB had no readable text');
      return Storage.addBook({
        title: title || stripExt(name),
        format: 'epub',
        content,
      });
    }
    throw new Error('Unsupported file type. Use TXT or EPUB.');
  }
  function stripExt(name) { return name.replace(/\.[^.]+$/, ''); }

  // ---- Bookmark: figure out nearest paragraph to current scroll ----
  function findCurrentParagraphIndex() {
    const viewportMid = window.innerHeight * 0.35;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < paragraphEls.length; i++) {
      const rect = paragraphEls[i].getBoundingClientRect();
      // Use top of paragraph; distance from "line we're currently reading"
      const dist = Math.abs(rect.top - viewportMid);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
      // Fast exit: if this paragraph is below viewport, we've gone past.
      if (rect.top > window.innerHeight) break;
    }
    return best;
  }

  function autoNameFor(paraIndex) {
    // Walk back to find nearest heading.
    let heading = null;
    for (let i = paraIndex; i >= 0; i--) {
      if (paragraphEls[i] && paragraphEls[i].tagName === 'H2') {
        heading = currentParagraphs[i];
        break;
      }
    }
    // Rough position label.
    const pct = Math.round((paraIndex / Math.max(paragraphEls.length - 1, 1)) * 100);
    if (heading) return `${heading} · ${pct}%`;
    return `${pct}% through`;
  }

  async function addBookmarkHere() {
    if (!currentBook) return;
    const paraIndex = findCurrentParagraphIndex();
    const text = currentParagraphs[paraIndex] || '';
    const snippet = text.length > 180 ? text.slice(0, 180).trim() + '…' : text;
    // Avoid an exact duplicate (same paragraph).
    const dup = currentBookmarks.find(b => b.paraIndex === paraIndex);
    if (dup) {
      showToast('Already bookmarked here');
      return;
    }
    const bm = await Storage.addBookmark({
      bookId: currentBook.id,
      paraIndex,
      snippet,
      name: autoNameFor(paraIndex),
    });
    currentBookmarks.push(bm);
    currentBookmarks.sort((a, b) => a.paraIndex - b.paraIndex);
    updateBookmarkChip();
    showToast('Bookmark saved');
    flashBookmarkIconSaved();
  }

  function flashBookmarkIconSaved() {
    bookmarkBtn.classList.add('is-saved');
    setTimeout(() => bookmarkBtn.classList.remove('is-saved'), 700);
  }

  bookmarkBtn.addEventListener('click', addBookmarkHere);

  function updateBookmarkChip() {
    bookmarkCount.textContent = String(currentBookmarks.length);
  }

  // ---- Sheet open/close ----
  function openSheet() {
    renderBookmarksList();
    sheetBackdrop.hidden = false;
    sheet.hidden = false;
  }
  function closeSheet() {
    sheet.hidden = true;
    sheetBackdrop.hidden = true;
  }
  viewBookmarksBtn.addEventListener('click', openSheet);
  closeSheetBtn.addEventListener('click', closeSheet);
  sheetBackdrop.addEventListener('click', closeSheet);

  function renderBookmarksList() {
    bookmarksList.innerHTML = '';
    if (!currentBookmarks.length) {
      bookmarksEmpty.hidden = false;
      return;
    }
    bookmarksEmpty.hidden = true;
    for (const bm of currentBookmarks) {
      const li = document.createElement('li');
      li.className = 'bookmark-item';

      const info = document.createElement('div');
      info.className = 'bookmark-info';
      const t = document.createElement('p');
      t.className = 'bookmark-title';
      t.textContent = bm.name;
      const s = document.createElement('p');
      s.className = 'bookmark-snippet';
      s.textContent = bm.snippet;
      info.appendChild(t);
      info.appendChild(s);

      const del = document.createElement('button');
      del.className = 'bookmark-del';
      del.setAttribute('aria-label', `Delete bookmark ${bm.name}`);
      del.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        await Storage.deleteBookmark(bm.id);
        currentBookmarks = currentBookmarks.filter(x => x.id !== bm.id);
        updateBookmarkChip();
        renderBookmarksList();
      });

      li.appendChild(info);
      li.appendChild(del);

      li.addEventListener('click', () => {
        const target = paragraphEls[bm.paraIndex];
        if (target) {
          closeSheet();
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('marked-bookmark');
          setTimeout(() => target.classList.remove('marked-bookmark'), 1800);
        }
      });

      bookmarksList.appendChild(li);
    }
  }

  // ---- Init ----
  showLibrary();
})();
