/**
 * Sonora — Step 2b: reader-first listening (no podcast screen).
 */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // -------- Elements --------
  const libraryView    = $('#library-view');
  const readerView     = $('#reader-view');
  const bookList       = $('#book-list');
  const emptyState     = $('#empty-state');
  const status         = $('#library-status');
  const fileInput      = $('#file-input');
  const readerTitle    = $('#reader-title');
  const readerProgress = $('#reader-progress');
  const readerContent  = $('#reader-content');
  const backBtn        = $('#back-btn');

  const readerDock     = $('#reader-dock');
  const listenBtn      = $('#listen-btn');
  const addBookmarkBtn = $('#add-bookmark-btn');
  const viewBookmarksBtn = $('#view-bookmarks-btn');
  const viewContentsBtn  = $('#view-contents-btn');
  const bookmarkCount  = $('#bookmark-count');

  // Audio bar
  const audioBar       = $('#audio-bar');
  const audioChapterLabel = $('#audio-chapter-label');
  const audioSentencePos  = $('#audio-sentence-pos');
  const audioProgressFill = $('#audio-progress-fill');
  const audioPlayBtn   = $('#audio-play-btn');
  const audioPlayIcon  = $('#audio-play-icon');
  const audioSkipBackBtn = $('#audio-skip-back-btn');
  const audioSkipFwdBtn  = $('#audio-skip-fwd-btn');
  const audioSpeedBtn  = $('#audio-speed-btn');
  const audioSpeedLabel = $('#audio-speed-label');
  const audioSleepBtn  = $('#audio-sleep-btn');
  const audioSleepLabel = $('#audio-sleep-label');
  const audioCloseBtn  = $('#audio-close-btn');

  // Sheets
  const sheetBackdrop  = $('#sheet-backdrop');
  const bookmarksSheet = $('#bookmarks-sheet');
  const bookmarksList  = $('#bookmarks-list');
  const bookmarksEmpty = $('#bookmarks-empty');
  const contentsSheet  = $('#contents-sheet');
  const contentsList   = $('#contents-list');
  const contentsEmpty  = $('#contents-empty');
  const voiceSheet     = $('#voice-sheet');
  const voiceDownloadBtn = $('#voice-download-btn');
  const voiceProgressWrap = $('#voice-progress-wrap');
  const voiceProgressFill = $('#voice-progress-fill');
  const voiceProgressText = $('#voice-progress-text');
  const sleepSheet     = $('#sleep-sheet');
  const speedSheet     = $('#speed-sheet');

  const toast          = $('#toast');

  // -------- State --------
  let currentBook = null;
  let currentParagraphs = [];
  let paragraphEls = [];
  let currentBookmarks = [];
  let currentChapters = [];
  let scrollRaf = null;

  // Current sentence highlight state
  let highlightedParaIdx = -1;
  let pendingListenFromIdx = null;  // if set, next play() jumps here first

  // =========================================================================
  // View routing
  // =========================================================================
  function showLibrary() {
    readerView.hidden = true;
    libraryView.hidden = false;
    try { Player.pause(); } catch {}
    hideAudioBar();
    currentBook = null;
    currentParagraphs = [];
    paragraphEls = [];
    currentBookmarks = [];
    currentChapters = [];
    highlightedParaIdx = -1;
    window.scrollTo(0, 0);
    renderLibrary();
  }

  async function showReader(book) {
    libraryView.hidden = true;
    readerView.hidden = false;
    currentBook = book;
    readerTitle.textContent = book.title;

    currentParagraphs = book.content
      .split(/\n{2,}/)
      .map(p => p.replace(/\n/g, ' ').trim())
      .filter(Boolean);
    currentChapters = (book.chapters && book.chapters.length)
      ? book.chapters
      : detectChaptersFromParagraphs(currentParagraphs);

    const chapterStarts = new Set(currentChapters.map(c => c.paraIndex));
    const chapterTitleByIndex = new Map(currentChapters.map(c => [c.paraIndex, c.title]));

    readerContent.innerHTML = '';
    paragraphEls = [];

    // Cover block
    const coverBlock = document.createElement('div');
    coverBlock.className = 'reader-cover-block';
    const cover = document.createElement('div');
    cover.className = 'reader-cover';
    if (book.coverDataUrl) {
      const img = document.createElement('img'); img.alt = ''; img.src = book.coverDataUrl;
      cover.appendChild(img);
    } else {
      cover.textContent = (book.title.charAt(0) || '·').toUpperCase();
    }
    const titleEl = document.createElement('p');
    titleEl.className = 'reader-book-title';
    titleEl.textContent = book.title;
    coverBlock.appendChild(cover);
    coverBlock.appendChild(titleEl);
    readerContent.appendChild(coverBlock);

    currentParagraphs.forEach((text, idx) => {
      if (chapterStarts.has(idx) && idx !== 0) {
        const br = document.createElement('div');
        br.className = 'chapter-break';
        br.textContent = chapterTitleByIndex.get(idx) || `Chapter ${chapterIndexOf(idx) + 1}`;
        readerContent.appendChild(br);
      }
      const isHeading =
        /^chapter\s+\d+/i.test(text) ||
        (text.length < 60 &&
          /^[A-Z][A-Za-z0-9 .,:;!?'"\-–—]{0,59}$/.test(text) &&
          !/[.!?]$/.test(text));
      const el = document.createElement(isHeading ? 'h2' : 'p');
      el.textContent = text;
      el.dataset.paraIndex = String(idx);
      el.dataset.originalText = text;
      readerContent.appendChild(el);
      paragraphEls.push(el);
    });

    window.scrollTo(0, 0);
    currentBookmarks = await Storage.listBookmarks(book.id);
    updateBookmarkChip();
    updateProgress();

    try {
      Player.loadBook({ book, chapters: currentChapters, paragraphs: currentParagraphs });
    } catch (err) {
      console.error('Player load failed', err);
    }
  }

  function chapterIndexOf(paraIndex) {
    for (let i = currentChapters.length - 1; i >= 0; i--) {
      if (currentChapters[i].paraIndex <= paraIndex) return i;
    }
    return 0;
  }

  function detectChaptersFromParagraphs(paras) {
    const chapters = [];
    const rx = /^\s*(chapter|prologue|epilogue|part|book)\b.*$/i;
    paras.forEach((p, idx) => {
      if (p.length < 80 && rx.test(p)) {
        chapters.push({ title: p.trim().slice(0, 100), paraIndex: idx });
      }
    });
    if (!chapters.length) chapters.push({ title: 'Beginning', paraIndex: 0 });
    else if (chapters[0].paraIndex !== 0) chapters.unshift({ title: 'Opening', paraIndex: 0 });
    return chapters;
  }

  backBtn.addEventListener('click', showLibrary);

  // =========================================================================
  // Library rendering
  // =========================================================================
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
      if (book.coverDataUrl) {
        const img = document.createElement('img'); img.alt = ''; img.src = book.coverDataUrl;
        cover.appendChild(img);
      } else {
        cover.textContent = (book.title.charAt(0) || '·').toUpperCase();
      }
      const info = document.createElement('div');
      info.className = 'book-info';
      const t = document.createElement('p'); t.className = 'book-title'; t.textContent = book.title;
      const m = document.createElement('p'); m.className = 'book-meta';
      const chapterNote = (book.chapters && book.chapters.length > 1) ? ` · ${book.chapters.length} chapters` : '';
      m.textContent = `${book.format.toUpperCase()} · ${formatSize(book.size)}${chapterNote} · ${formatDate(book.addedAt)}`;
      info.appendChild(t); info.appendChild(m);
      const del = document.createElement('button');
      del.className = 'book-delete';
      del.setAttribute('aria-label', `Delete ${book.title}`);
      del.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="3 6 5 6 21 6"/>
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
        <path d="M10 11v6"/><path d="M14 11v6"/>
        <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/></svg>`;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm(`Delete "${book.title}" and its bookmarks?`)) {
          await Storage.deleteBook(book.id);
          renderLibrary();
        }
      });
      li.appendChild(cover); li.appendChild(info); li.appendChild(del);
      const open = async () => { const fresh = await Storage.getBook(book.id); if (fresh) showReader(fresh); };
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
    const d = new Date(ms); const today = new Date();
    if (d.toDateString() === today.toDateString()) return 'today';
    const diffDays = Math.round((today - d) / 86400000);
    if (diffDays === 1) return 'yesterday';
    if (diffDays < 7) return `${diffDays} days ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // =========================================================================
  // Status / Toast
  // =========================================================================
  let statusTimer = null;
  function setStatus(msg, kind = '') {
    status.textContent = msg || '';
    status.className = 'status' + (kind ? ' ' + kind : '');
    clearTimeout(statusTimer);
    if (msg && kind !== 'error') {
      statusTimer = setTimeout(() => {
        if (status.textContent === msg) { status.textContent = ''; status.className = 'status'; }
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

  // =========================================================================
  // File intake
  // =========================================================================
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
      const paras = content.split(/\n{2,}/).map(p => p.replace(/\n/g, ' ').trim()).filter(Boolean);
      const chapters = detectChaptersFromParagraphs(paras);
      return Storage.addBook({ title: stripExt(name), format: 'txt', content, chapters, coverDataUrl: null });
    }
    if (lower.endsWith('.epub') || file.type === 'application/epub+zip') {
      const { title, content, chapters, coverDataUrl } = await EpubParser.parse(file);
      if (!content.trim()) throw new Error('EPUB had no readable text');
      return Storage.addBook({ title: title || stripExt(name), format: 'epub', content, chapters, coverDataUrl });
    }
    throw new Error('Unsupported file type. Use TXT or EPUB.');
  }
  function stripExt(name) { return name.replace(/\.[^.]+$/, ''); }

  // =========================================================================
  // Scroll / progress
  // =========================================================================
  function findCurrentParagraphIndex() {
    const viewportMid = window.innerHeight * 0.35;
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < paragraphEls.length; i++) {
      const rect = paragraphEls[i].getBoundingClientRect();
      const dist = Math.abs(rect.top - viewportMid);
      if (dist < bestDist) { bestDist = dist; best = i; }
      if (rect.top > window.innerHeight) break;
    }
    return best;
  }
  function updateProgress() {
    if (!currentBook) return;
    const idx = findCurrentParagraphIndex();
    const chIdx = chapterIndexOf(idx);
    const total = currentChapters.length;
    const pct = Math.round((idx / Math.max(paragraphEls.length - 1, 1)) * 100);
    if (total > 1) readerProgress.textContent = `Chapter ${chIdx + 1} of ${total} · ${pct}%`;
    else readerProgress.textContent = `${pct}%`;
  }
  window.addEventListener('scroll', () => {
    if (readerView.hidden) return;
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      updateProgress();
    });
  }, { passive: true });

  // =========================================================================
  // Bookmarks
  // =========================================================================
  function autoNameFor(paraIndex) {
    const chIdx = chapterIndexOf(paraIndex);
    const chTitle = currentChapters[chIdx] ? currentChapters[chIdx].title : null;
    const pct = Math.round((paraIndex / Math.max(paragraphEls.length - 1, 1)) * 100);
    if (chTitle) return `${chTitle} · ${pct}%`;
    return `${pct}% through`;
  }
  async function addBookmarkHere() {
    if (!currentBook) return;
    const paraIndex = findCurrentParagraphIndex();
    const text = currentParagraphs[paraIndex] || '';
    const snippet = text.length > 180 ? text.slice(0, 180).trim() + '…' : text;
    const dup = currentBookmarks.find(b => b.paraIndex === paraIndex);
    if (dup) { showToast('Already bookmarked here'); return; }
    const bm = await Storage.addBookmark({
      bookId: currentBook.id, paraIndex, snippet, name: autoNameFor(paraIndex),
    });
    currentBookmarks.push(bm);
    currentBookmarks.sort((a, b) => a.paraIndex - b.paraIndex);
    updateBookmarkChip();
    showToast('Bookmark saved');
  }
  addBookmarkBtn.addEventListener('click', addBookmarkHere);
  function updateBookmarkChip() { bookmarkCount.textContent = String(currentBookmarks.length); }

  // =========================================================================
  // Sheets
  // =========================================================================
  function closeAllSheets() {
    bookmarksSheet.hidden = true;
    contentsSheet.hidden = true;
    sleepSheet.hidden = true;
    speedSheet.hidden = true;
    voiceSheet.hidden = true;
    sheetBackdrop.hidden = true;
  }
  function openSheet(sheetEl, renderFn) {
    if (renderFn) renderFn();
    sheetBackdrop.hidden = false;
    sheetEl.hidden = false;
  }
  viewBookmarksBtn.addEventListener('click', () => openSheet(bookmarksSheet, renderBookmarksList));
  viewContentsBtn.addEventListener('click',  () => openSheet(contentsSheet,  renderContentsList));
  sheetBackdrop.addEventListener('click', closeAllSheets);
  $$('.close-sheet-btn').forEach(b => b.addEventListener('click', closeAllSheets));

  function renderBookmarksList() {
    bookmarksList.innerHTML = '';
    if (!currentBookmarks.length) { bookmarksEmpty.hidden = false; return; }
    bookmarksEmpty.hidden = true;
    for (const bm of currentBookmarks) {
      const li = document.createElement('li');
      li.className = 'bookmark-item';
      const info = document.createElement('div');
      info.className = 'bookmark-info';
      const t = document.createElement('p');
      t.className = 'bookmark-title'; t.textContent = bm.name;
      const s = document.createElement('p');
      s.className = 'bookmark-snippet'; s.textContent = bm.snippet;
      info.appendChild(t); info.appendChild(s);

      const actions = document.createElement('div');
      actions.className = 'bookmark-actions';

      const playBtn = document.createElement('button');
      playBtn.className = 'bookmark-play';
      playBtn.setAttribute('aria-label', `Listen from ${bm.name}`);
      playBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"
        stroke="none" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
      playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startListeningFromParagraph(bm.paraIndex);
      });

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

      actions.appendChild(playBtn);
      actions.appendChild(del);

      li.appendChild(info); li.appendChild(actions);
      li.addEventListener('click', () => jumpToParagraph(bm.paraIndex));
      bookmarksList.appendChild(li);
    }
  }

  function renderContentsList() {
    contentsList.innerHTML = '';
    if (!currentChapters.length) { contentsEmpty.hidden = false; return; }
    contentsEmpty.hidden = true;
    const currentIdx = findCurrentParagraphIndex();
    const currentChIdx = chapterIndexOf(currentIdx);
    currentChapters.forEach((ch, i) => {
      const li = document.createElement('li');
      li.className = 'contents-item' + (i === currentChIdx ? ' is-current' : '');
      const info = document.createElement('div');
      info.className = 'contents-info';
      const t = document.createElement('p');
      t.className = 'contents-title'; t.textContent = ch.title;
      const m = document.createElement('p');
      m.className = 'contents-meta';
      m.textContent = `Chapter ${i + 1} of ${currentChapters.length}`;
      info.appendChild(t); info.appendChild(m);
      li.appendChild(info);
      li.addEventListener('click', () => jumpToParagraph(ch.paraIndex));
      contentsList.appendChild(li);
    });
  }

  function jumpToParagraph(paraIndex) {
    closeAllSheets();
    const target = paragraphEls[paraIndex];
    if (target) {
      const y = target.getBoundingClientRect().top + window.scrollY - 80;
      window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
      target.classList.add('marked-bookmark');
      setTimeout(() => target.classList.remove('marked-bookmark'), 1800);
      setTimeout(updateProgress, 500);
    }
    try { Player.jumpToParagraph(paraIndex); } catch {}
  }

  // =========================================================================
  // Listening
  // =========================================================================
  listenBtn.addEventListener('click', async () => {
    // From the Listen pill: start from current scroll position
    const paraIdx = findCurrentParagraphIndex();
    await startListeningFromParagraph(paraIdx);
  });

  async function startListeningFromParagraph(paraIdx) {
    try {
      await Player.ensureLibLoaded();
      const have = await Player.isVoiceDownloaded();
      if (!have) {
        pendingListenFromIdx = paraIdx;
        openSheet(voiceSheet);
        return;
      }
      // Position player + show audio bar
      Player.jumpToParagraph(paraIdx);
      showAudioBar();
      Player.play().catch(err => {
        console.error(err);
        showToast('Could not start playback');
      });
    } catch (err) {
      console.error(err);
      pendingListenFromIdx = paraIdx;
      openSheet(voiceSheet);
    }
  }

  voiceDownloadBtn.addEventListener('click', async () => {
    voiceDownloadBtn.disabled = true;
    voiceDownloadBtn.textContent = 'Downloading…';
    voiceProgressWrap.hidden = false;
    try {
      await Player.downloadVoice((frac, statusText) => {
        const pct = Math.round(frac * 100);
        voiceProgressFill.style.width = pct + '%';
        voiceProgressText.textContent = statusText ? `${statusText} ${pct}%` : `${pct}%`;
      });
      voiceDownloadBtn.textContent = 'Downloaded';
      voiceProgressText.textContent = 'Ready!';
      setTimeout(() => {
        closeAllSheets();
        voiceDownloadBtn.disabled = false;
        voiceDownloadBtn.textContent = 'Download voice';
        voiceProgressWrap.hidden = true;
        voiceProgressFill.style.width = '0%';
        const paraIdx = pendingListenFromIdx !== null ? pendingListenFromIdx : findCurrentParagraphIndex();
        pendingListenFromIdx = null;
        Player.jumpToParagraph(paraIdx);
        showAudioBar();
        Player.play().catch(err => showToast('Could not start playback'));
      }, 600);
    } catch (err) {
      console.error(err);
      voiceProgressText.textContent = 'Download failed: ' + (err.message || 'unknown');
      voiceDownloadBtn.disabled = false;
      voiceDownloadBtn.textContent = 'Retry';
    }
  });

  // =========================================================================
  // Audio bar show/hide + controls
  // =========================================================================
  function showAudioBar() {
    audioBar.hidden = false;
    readerDock.hidden = true;
    readerView.classList.add('is-listening');
  }
  function hideAudioBar() {
    audioBar.hidden = true;
    readerDock.hidden = false;
    readerView.classList.remove('is-listening');
    // Clear any active sentence highlight
    clearSentenceHighlight();
  }

  audioPlayBtn.addEventListener('click', () => Player.toggle());
  audioSkipBackBtn.addEventListener('click', () => Player.skipBackward());
  audioSkipFwdBtn.addEventListener('click', () => Player.skipForward());
  audioSpeedBtn.addEventListener('click', () => openSheet(speedSheet));
  audioSleepBtn.addEventListener('click', () => openSheet(sleepSheet));
  audioCloseBtn.addEventListener('click', () => {
    try { Player.pause(); } catch {}
    hideAudioBar();
  });

  $$('.speed-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const rate = Number(btn.dataset.speed);
      Player.setSpeed(rate);
      audioSpeedLabel.textContent = rate.toFixed(1) + '×';
      markActiveChip('.speed-chip', btn);
      closeAllSheets();
    });
  });
  $$('.sleep-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const v = btn.dataset.sleep;
      if (v === 'off') {
        Player.cancelSleep();
        audioSleepLabel.textContent = '';
        showToast('Sleep timer off');
      } else if (v === 'eoc') {
        Player.setSleepEndOfChapter();
        audioSleepLabel.textContent = 'EoC';
        showToast('Will stop at end of chapter');
      } else {
        const min = Number(v);
        Player.setSleepMinutes(min);
        audioSleepLabel.textContent = `${min}m`;
        showToast(`Sleep timer: ${min} minutes`);
      }
      markActiveChip('.sleep-chip', btn);
      closeAllSheets();
    });
  });
  function markActiveChip(selector, activeEl) {
    document.querySelectorAll(selector).forEach(c => c.classList.remove('is-active'));
    activeEl.classList.add('is-active');
  }

  // =========================================================================
  // Player hooks → drive the UI
  // =========================================================================
  Player.hooks.onPlayStateChange = (isPlaying, isBuffering) => {
    audioPlayBtn.classList.toggle('is-buffering', isBuffering);
    setPlayIcon(isPlaying);
  };

  Player.hooks.onSentenceChange = (idx, s) => {
    highlightSentenceInReader(s);
    const st = Player.getState();
    // Chapter label
    const chTitle = s && currentChapters[s.chapterIndex] ? currentChapters[s.chapterIndex].title : '';
    const chNum = s ? (s.chapterIndex + 1) : '';
    audioChapterLabel.textContent = chTitle
      ? `Chapter ${chNum} · ${chTitle}`
      : '—';
    audioSentencePos.textContent = st.totalSentences
      ? `${st.sentenceIdx + 1} / ${st.totalSentences}` : '—';
    const pct = st.totalSentences > 0 ? ((st.sentenceIdx + 1) / st.totalSentences) * 100 : 0;
    audioProgressFill.style.width = pct + '%';
  };

  Player.hooks.onSleepTick = (msLeft) => {
    if (msLeft === null) {
      audioSleepLabel.textContent = '';
    } else if (msLeft === -1) {
      audioSleepLabel.textContent = 'EoC';
    } else {
      const mins = Math.floor(msLeft / 60000);
      const secs = Math.floor((msLeft % 60000) / 1000);
      audioSleepLabel.textContent = `${mins}:${String(secs).padStart(2, '0')}`;
    }
  };

  Player.hooks.onEnd = () => {
    showToast('Reached end of book');
    hideAudioBar();
  };

  function setPlayIcon(isPlaying) {
    if (isPlaying) {
      audioPlayIcon.innerHTML =
        '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>';
    } else {
      audioPlayIcon.innerHTML = '<polygon points="6 4 20 12 6 20 6 4"/>';
    }
  }

  // =========================================================================
  // Sentence highlight in reader
  // =========================================================================
  function clearSentenceHighlight() {
    if (highlightedParaIdx >= 0 && paragraphEls[highlightedParaIdx]) {
      const prev = paragraphEls[highlightedParaIdx];
      prev.textContent = prev.dataset.originalText;
    }
    highlightedParaIdx = -1;
  }

  function highlightSentenceInReader(sentence) {
    clearSentenceHighlight();
    if (!sentence) return;
    const paraEl = paragraphEls[sentence.paraIndex];
    if (!paraEl) return;
    const originalText = paraEl.dataset.originalText || paraEl.textContent;
    let idx = originalText.indexOf(sentence.text);
    let length = sentence.text.length;
    if (idx < 0) {
      const needle = sentence.text.trim();
      idx = originalText.indexOf(needle);
      length = needle.length;
      if (idx < 0) return;
    }
    const before = originalText.slice(0, idx);
    const hi     = originalText.slice(idx, idx + length);
    const after  = originalText.slice(idx + length);
    paraEl.innerHTML = '';
    if (before) paraEl.appendChild(document.createTextNode(before));
    const span = document.createElement('span');
    span.className = 'sentence-highlight';
    span.textContent = hi;
    paraEl.appendChild(span);
    if (after) paraEl.appendChild(document.createTextNode(after));
    highlightedParaIdx = sentence.paraIndex;

    // Auto-scroll: keep highlight in view
    const rect = paraEl.getBoundingClientRect();
    const barHeight = audioBar.hidden ? 0 : audioBar.offsetHeight;
    const vh = window.innerHeight - barHeight;
    if (rect.top < 80 || rect.bottom > vh - 40) {
      const y = rect.top + window.scrollY - vh / 3;
      window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    }
  }

  // =========================================================================
  // Init
  // =========================================================================
  showLibrary();
})();
