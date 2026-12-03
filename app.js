/**
 * Sonora — Step 1
 * Add TXT/EPUB → library saved on device → open and read.
 */
(function () {
  const $ = (sel) => document.querySelector(sel);

  const libraryView = $('#library-view');
  const readerView  = $('#reader-view');
  const bookList    = $('#book-list');
  const emptyState  = $('#empty-state');
  const status      = $('#library-status');
  const fileInput   = $('#file-input');
  const readerTitle = $('#reader-title');
  const readerContent = $('#reader-content');
  const backBtn     = $('#back-btn');

  // ---------- View routing ----------
  function showLibrary() {
    readerView.hidden = true;
    libraryView.hidden = false;
    window.scrollTo(0, 0);
    renderLibrary();
  }

  function showReader(book) {
    libraryView.hidden = true;
    readerView.hidden = false;
    readerTitle.textContent = book.title;
    // Render as paragraphs so line breaks look natural.
    const paragraphs = book.content.split(/\n{2,}/).filter(p => p.trim());
    readerContent.innerHTML = '';
    for (const para of paragraphs) {
      const p = document.createElement('p');
      p.textContent = para.replace(/\n/g, ' ').trim();
      readerContent.appendChild(p);
    }
    window.scrollTo(0, 0);
  }

  backBtn.addEventListener('click', showLibrary);

  // ---------- Library rendering ----------
  async function renderLibrary() {
    const books = await Storage.listBooks();
    bookList.innerHTML = '';
    emptyState.hidden = books.length > 0;
    for (const book of books) {
      const li = document.createElement('li');
      li.className = 'book-item';
      li.setAttribute('role', 'button');
      li.tabIndex = 0;

      const info = document.createElement('div');
      info.className = 'book-info';
      const t = document.createElement('p');
      t.className = 'book-title';
      t.textContent = book.title;
      const m = document.createElement('p');
      m.className = 'book-meta';
      m.textContent = `${book.format.toUpperCase()} · ${formatSize(book.size)} · added ${formatDate(book.addedAt)}`;
      info.appendChild(t);
      info.appendChild(m);

      const del = document.createElement('button');
      del.className = 'book-delete';
      del.setAttribute('aria-label', `Delete ${book.title}`);
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm(`Delete "${book.title}"?`)) {
          await Storage.deleteBook(book.id);
          renderLibrary();
        }
      });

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
    const sameDay = d.toDateString() === today.toDateString();
    if (sameDay) {
      return 'today';
    }
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // ---------- Status messages ----------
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

  // ---------- File intake ----------
  fileInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ''; // allow re-selecting the same file next time
    if (!files.length) return;

    for (const file of files) {
      try {
        setStatus(`Reading "${file.name}"…`);
        const book = await ingestFile(file);
        if (book) {
          setStatus(`Added "${book.title}".`, 'success');
        }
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
      const title = stripExt(name);
      return Storage.addBook({ title, format: 'txt', content });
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

  function stripExt(name) {
    return name.replace(/\.[^.]+$/, '');
  }

  // ---------- Init ----------
  showLibrary();
})();
