/**
 * Sonora player — Step 2e: multi-sentence chunking + trim-silence + dual elements + mood.
 *
 * Key changes from 2d:
 *   - Sentences from the same paragraph are grouped into CHUNKS of up to ~280 chars
 *     and synthesised in one Piper call. Prosody carries across the chunk's sentences,
 *     so successive sentences sound like one continuous thought instead of independent
 *     fragments.
 *   - Highlight still updates per sentence: we estimate each sentence's start time
 *     inside the chunk by character ratio, and tick with 'timeupdate'.
 *   - Skip 15s moves ~2 sentences (coarse but intuitive); within a chunk, this seeks
 *     by time.
 *   - Dual audio elements retained (seamless chunk-to-chunk handoff).
 *   - AudioUtils.enhanceWav + mood untouched.
 */
const Player = (() => {

  const DEFAULT_VOICE_ID = 'en_US-amy-medium';
  let voiceId = DEFAULT_VOICE_ID;
  const LOOKAHEAD      = 2;                   // chunks ahead
  const CHUNK_MAX_CHARS = 280;
  const SKIP_SECONDS = 15;

  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEAQB8AAEAfAAABAAgAAABmYWN0BAAAAAAAAABkYXRhAAAAAA==';

  // State
  let tts = null;

  let currentBook = null;
  let sentences = [];        // [{ text, paraIndex, chapterIndex, isLastInPara, isLastInChapter }]
  let chunks = [];           // [{ text, sentences: [sentence], paraIndex, chapterIndex, isLastInPara, isLastInChapter, firstSentenceIdx }]
  let currentChunkIdx = 0;
  let currentSentenceIdx = 0;

  let isPlaying = false;
  let isBuffering = false;

  // Dual audio
  let audioA = null;
  let audioB = null;
  let currentEl = null;
  let nextEl = null;
  let nextLoadedChunkIdx = -1;

  let chunkQueue = new Map();  // chunkIdx -> { url }
  let synthInFlight = new Set();

  let playbackRate = 1.0;
  let moodEnabled = false;

  // Sleep timer
  let sleepDeadline = 0;
  let sleepEOC = false;
  let sleepTickTimer = null;

  // Hooks
  const hooks = {
    onSentenceChange: null,
    onPlayStateChange: null,
    onSleepTick: null,
    onReady: null,
    onEnd: null,
  };

  // =========================================================================
  // Sentence splitting
  // =========================================================================
  const ABBREV = new Set([
    'Mr','Mrs','Ms','Dr','Prof','Jr','Sr','St','Mt','etc','vs',
    'Rev','Hon','Capt','Cmdr','Lt','Sgt','Fr','Co','Inc','Ltd',
    'U.S','U.K','U.N','e.g','i.e','a.m','p.m','p.s','Ph.D','M.D',
    'No','Vol','Fig','pp','p',
  ]);

  function splitTextIntoSentences(text) {
    const out = [];
    let buf = '';
    const n = text.length;
    let i = 0;
    while (i < n) {
      const ch = text[i];
      buf += ch;
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        let j = i + 1;
        while (j < n && /[)"'""”’]/.test(text[j])) j++;
        let ws = j;
        while (ws < n && /\s/.test(text[ws])) ws++;
        if (ws >= n) {
          buf += text.slice(i + 1);
          out.push(buf.trim());
          buf = '';
          i = n;
          break;
        }
        const next = text[ws];
        if (/[A-Z"'""“‘(]/.test(next)) {
          const prevWord = /(\b[A-Za-z]+)\.$/.exec(buf);
          const abbr = prevWord && ABBREV.has(prevWord[1]);
          if (!abbr) {
            buf += text.slice(i + 1, j);
            out.push(buf.trim());
            buf = '';
            i = ws;
            continue;
          }
        }
      }
      i++;
    }
    if (buf.trim()) out.push(buf.trim());
    return out.filter(s => s.length >= 2);
  }

  function buildSentences(book, chapters, paragraphs) {
    const result = [];
    const chapterOfPara = new Map();
    for (let i = 0; i < paragraphs.length; i++) {
      let ch = 0;
      for (let c = chapters.length - 1; c >= 0; c--) {
        if (chapters[c].paraIndex <= i) { ch = c; break; }
      }
      chapterOfPara.set(i, ch);
    }
    paragraphs.forEach((paraText, paraIdx) => {
      const sents = splitTextIntoSentences(paraText);
      const nParaSents = sents.length;
      sents.forEach((s, j) => {
        result.push({
          text: s,
          paraIndex: paraIdx,
          chapterIndex: chapterOfPara.get(paraIdx) || 0,
          isLastInPara: j === nParaSents - 1,
        });
      });
    });
    for (let i = 0; i < result.length; i++) {
      const nextSameChapter = (i + 1 < result.length) &&
        (result[i + 1].chapterIndex === result[i].chapterIndex);
      result[i].isLastInChapter = !nextSameChapter;
    }
    return result;
  }

  /**
   * Group sentences into chunks.
   *   - Mood OFF: group multiple sentences from same paragraph (natural prosody).
   *   - Mood ON:  one sentence per chunk so each gets its OWN mood params.
   */
  function buildChunks(sents) {
    const out = [];
    if (moodEnabled) {
      for (let i = 0; i < sents.length; i++) {
        const s = sents[i];
        out.push({
          firstSentenceIdx: i,
          text: s.text,
          sentences: [s],
          paraIndex: s.paraIndex,
          chapterIndex: s.chapterIndex,
          charCounts: [s.text.length],
        });
      }
    } else {
      let cur = null;
      for (let i = 0; i < sents.length; i++) {
        const s = sents[i];
        const needsNewChunk = !cur
          || cur.paraIndex !== s.paraIndex
          || cur.chapterIndex !== s.chapterIndex
          || (cur.text.length + 1 + s.text.length > CHUNK_MAX_CHARS);
        if (needsNewChunk) {
          cur = {
            firstSentenceIdx: i,
            text: s.text,
            sentences: [s],
            paraIndex: s.paraIndex,
            chapterIndex: s.chapterIndex,
            charCounts: [s.text.length],
          };
          out.push(cur);
        } else {
          cur.text += ' ' + s.text;
          cur.sentences.push(s);
          cur.charCounts.push(s.text.length);
        }
      }
    }
    for (let i = 0; i < out.length; i++) {
      const next = out[i + 1];
      out[i].isLastInPara = !next || next.paraIndex !== out[i].paraIndex;
      out[i].isLastInChapter = !next || next.chapterIndex !== out[i].chapterIndex;
    }
    return out;
  }

  function chunkIdxForSentence(sentenceIdx) {
    // Chunks are contiguous; binary-search or linear scan.
    for (let i = chunks.length - 1; i >= 0; i--) {
      if (chunks[i].firstSentenceIdx <= sentenceIdx) return i;
    }
    return 0;
  }

  // =========================================================================
  // Library + voice loading
  // =========================================================================
  async function ensureLibLoaded(onProgress) {
    if (tts) return tts;
    onProgress && onProgress(0, 'Loading voice engine…');
    tts = await import('./vits-web.js');
    return tts;
  }
  async function isVoiceDownloaded() {
    try { await ensureLibLoaded(); const list = await tts.stored(); return list.includes(voiceId); }
    catch { return false; }
  }
  async function downloadVoice(onProgress) {
    await ensureLibLoaded(onProgress);
    await tts.download(voiceId, (p) => {
      if (p && p.total) onProgress && onProgress(p.loaded / p.total, 'Downloading voice…');
    });
    onProgress && onProgress(1, 'Done');
  }

  // =========================================================================
  // Book load
  // =========================================================================
  function loadBook({ book, chapters: chapterList, paragraphs, startAt = 0 }) {
    currentBook = book;
    sentences = buildSentences(book, chapterList, paragraphs);
    chunks = buildChunks(sentences);
    currentSentenceIdx = clampSentence(startAt);
    currentChunkIdx = chunkIdxForSentence(currentSentenceIdx);
    resetQueue();
    hooks.onReady && hooks.onReady();
  }
  function clampSentence(idx) { return Math.max(0, Math.min(idx, Math.max(sentences.length - 1, 0))); }
  function setMoodEnabled(on) {
    const was = moodEnabled;
    moodEnabled = !!on;
    if (was !== moodEnabled) {
      // Rebuild chunks under the new mode.
      chunks = buildChunks(sentences);
      currentChunkIdx = chunkIdxForSentence(currentSentenceIdx);
      resetQueue();
      kickSynthesizer();
    }
  }

  function setVoice(newVoiceId) {
    if (!newVoiceId || newVoiceId === voiceId) return;
    voiceId = newVoiceId;
    resetQueue();
    if (isPlaying) {
      if (currentEl) currentEl.pause();
      playCurrent();
    }
  }
  function getVoice() { return voiceId; }
  function resetQueue() {
    for (const [, entry] of chunkQueue) { try { URL.revokeObjectURL(entry.url); } catch {} }
    chunkQueue = new Map();
    synthInFlight = new Set();
    nextLoadedChunkIdx = -1;
  }

  // =========================================================================
  // Audio elements
  // =========================================================================
  function ensureAudioEls() {
    if (audioA && audioB) return;
    audioA = new Audio();
    audioB = new Audio();
    audioA.preload = 'auto'; audioB.preload = 'auto';
    audioA.addEventListener('ended', () => onElEnded(audioA));
    audioB.addEventListener('ended', () => onElEnded(audioB));
    audioA.addEventListener('timeupdate', () => onTimeUpdate(audioA));
    audioB.addEventListener('timeupdate', () => onTimeUpdate(audioB));
    currentEl = audioA;
    nextEl = audioB;
  }
  function swapRoles() { const t = currentEl; currentEl = nextEl; nextEl = t; }

  // =========================================================================
  // Synthesis (chunk-level, mood-aware, enhanced)
  // =========================================================================
  function trailingPauseMsFor(chunk) {
    // User asked: no extra pause after paragraph.
    if (chunk.isLastInChapter) return 400;    // small chapter breather only
    return 60;                                // uniform inter-chunk gap
  }

  async function synthesizeChunk(idx) {
    const chunk = chunks[idx];
    if (!chunk) return null;
    // Mood from the FIRST sentence's cues. Reasonable: the "he whispered" verb
    // usually sits at the start/mid of the first sentence.
    const mood = moodEnabled ? Mood.detect(chunk.sentences[0].text) : 'neutral';
    const params = Mood.paramsFor(mood);
    const scales = moodEnabled ? Mood.scalesFor(mood) : undefined;
    try {
      const raw = await tts.predict({ text: chunk.text, voiceId: voiceId, scales });
      const enhanced = await AudioUtils.enhanceWav(raw, {
        leadingPadMs: 10,
        trailingPadMs: 20,
        trailingPauseMs: trailingPauseMsFor(chunk),
        gain: params.gain,
      });
      return URL.createObjectURL(enhanced);
    } catch (err) {
      console.error('Synthesize failed', idx, err);
      return null;
    }
  }

  function kickSynthesizer() {
    if (!isPlaying) return;
    for (let i = 0; i < LOOKAHEAD; i++) {
      const target = currentChunkIdx + i;
      if (target >= chunks.length) break;
      if (chunkQueue.has(target)) continue;
      if (synthInFlight.has(target)) continue;
      synthInFlight.add(target);
      synthesizeChunk(target).then(url => {
        synthInFlight.delete(target);
        if (url) {
          chunkQueue.set(target, { url });
          if (isPlaying && target === currentChunkIdx && currentEl && currentEl.paused) {
            playCurrent();
          }
          preloadNextIntoFreeEl();
        }
      });
    }
  }

  function preloadNextIntoFreeEl() {
    if (!nextEl) return;
    const target = currentChunkIdx + 1;
    if (nextLoadedChunkIdx === target) return;
    const entry = chunkQueue.get(target);
    if (!entry) return;
    nextEl.src = entry.url;
    nextEl.load();
    nextLoadedChunkIdx = target;
  }

  function cleanupQueueBefore(keepFromIdx) {
    for (const [idx, entry] of chunkQueue.entries()) {
      if (idx < keepFromIdx - 1) {
        try { URL.revokeObjectURL(entry.url); } catch {}
        chunkQueue.delete(idx);
      }
    }
  }

  function playCurrent() {
    const entry = chunkQueue.get(currentChunkIdx);
    if (!entry) {
      setBuffering(true);
      kickSynthesizer();
      return;
    }
    setBuffering(false);
    const needsLoad = !currentEl.src || currentEl.src !== entry.url;
    if (needsLoad) currentEl.src = entry.url;
    currentEl.playbackRate = playbackRate;
    currentEl.play().catch(err => console.error('play() failed', err));
    // First sentence of the chunk is now "current".
    setCurrentSentenceWithinChunk(0);
    kickSynthesizer();
    preloadNextIntoFreeEl();
  }

  /**
   * For highlight timing within a chunk: track which sub-sentence is active
   * based on the char-ratio of the audio's currentTime.
   */
  let highlightSubIdx = -1;
  function setCurrentSentenceWithinChunk(subIdx) {
    const chunk = chunks[currentChunkIdx];
    if (!chunk) return;
    if (subIdx === highlightSubIdx) return;
    highlightSubIdx = subIdx;
    const sentenceIdx = chunk.firstSentenceIdx + subIdx;
    currentSentenceIdx = sentenceIdx;
    hooks.onSentenceChange && hooks.onSentenceChange(sentenceIdx, sentences[sentenceIdx]);
  }

  function onTimeUpdate(whichEl) {
    if (whichEl !== currentEl || !currentEl.duration) return;
    const chunk = chunks[currentChunkIdx];
    if (!chunk || chunk.sentences.length === 1) return;
    const total = chunk.charCounts.reduce((a, b) => a + b, 0);
    const frac = currentEl.currentTime / currentEl.duration;
    let accum = 0;
    let sub = 0;
    for (let i = 0; i < chunk.charCounts.length; i++) {
      accum += chunk.charCounts[i];
      if (frac < accum / total) { sub = i; break; }
      sub = i;
    }
    setCurrentSentenceWithinChunk(sub);
  }

  function onElEnded(whichEl) {
    if (whichEl !== currentEl) return;
    const chunk = chunks[currentChunkIdx];
    // Sleep: end-of-chapter
    if (sleepEOC && chunk && chunk.isLastInChapter) {
      cancelSleep(); pause(); return;
    }
    if (sleepDeadline && Date.now() >= sleepDeadline) { cancelSleep(); pause(); return; }
    currentChunkIdx++;
    if (currentChunkIdx >= chunks.length) {
      pause(); hooks.onEnd && hooks.onEnd(); return;
    }
    cleanupQueueBefore(currentChunkIdx);
    if (nextLoadedChunkIdx === currentChunkIdx) {
      swapRoles();
      nextLoadedChunkIdx = -1;
      const entry = chunkQueue.get(currentChunkIdx);
      if (!entry) { setBuffering(true); kickSynthesizer(); return; }
      setBuffering(false);
      currentEl.playbackRate = playbackRate;
      currentEl.play().catch(err => console.error('play() failed', err));
      highlightSubIdx = -1;
      setCurrentSentenceWithinChunk(0);
      kickSynthesizer();
      preloadNextIntoFreeEl();
    } else {
      highlightSubIdx = -1;
      playCurrent();
    }
  }

  // =========================================================================
  // Public controls
  // =========================================================================
  async function play() {
    if (!sentences.length) return;
    ensureAudioEls();
    if (currentEl && (!currentEl.src || currentEl.src === SILENT_WAV)) {
      try { currentEl.src = SILENT_WAV; await currentEl.play(); currentEl.pause(); } catch {}
    }
    if (!tts || !(await isVoiceDownloaded())) throw new Error('Voice not ready');
    isPlaying = true;
    setPlayState();
    playCurrent();
    startSleepTick();
  }
  function pause() {
    isPlaying = false;
    if (currentEl) currentEl.pause();
    setBuffering(false);
    setPlayState();
    stopSleepTick();
  }
  function toggle() { return isPlaying ? pause() : play(); }

  /** Skip by seconds (positive forward, negative back). Within chunk, seek audio. */
  function skipBySeconds(sec) {
    if (!currentEl) return;
    const chunk = chunks[currentChunkIdx];
    if (!chunk) return;
    const dur = currentEl.duration || 0;
    const t = currentEl.currentTime + sec;
    if (t >= 0 && t <= dur) {
      currentEl.currentTime = t;
      // Nudge highlight
      onTimeUpdate(currentEl);
      return;
    }
    if (t > dur) {
      // Overshoot: jump to next chunk start.
      jumpToChunk(currentChunkIdx + 1);
    } else {
      // Undershoot: jump to previous chunk start.
      jumpToChunk(Math.max(0, currentChunkIdx - 1));
    }
  }
  function skipForward() { skipBySeconds(SKIP_SECONDS); }
  function skipBackward() { skipBySeconds(-SKIP_SECONDS); }

  function jumpToChunk(idx) {
    const target = Math.max(0, Math.min(idx, chunks.length - 1));
    currentChunkIdx = target;
    currentSentenceIdx = chunks[target].firstSentenceIdx;
    highlightSubIdx = -1;
    nextLoadedChunkIdx = -1;
    cleanupQueueBefore(currentChunkIdx);
    if (isPlaying) {
      if (currentEl) currentEl.pause();
      playCurrent();
    } else {
      hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
    }
  }

  function jumpToSentence(idx) {
    const s = clampSentence(idx);
    const ch = chunkIdxForSentence(s);
    if (ch !== currentChunkIdx) {
      jumpToChunk(ch);
    } else {
      currentSentenceIdx = s;
      highlightSubIdx = -1;
      hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
    }
  }
  function jumpToParagraph(paraIdx) {
    const idx = sentences.findIndex(s => s.paraIndex === paraIdx);
    if (idx >= 0) jumpToSentence(idx);
  }

  function setSpeed(rate) {
    playbackRate = Math.max(0.5, Math.min(2.5, Number(rate) || 1.0));
    if (currentEl) currentEl.playbackRate = playbackRate;
    if (nextEl) nextEl.playbackRate = playbackRate;
  }
  function getSpeed() { return playbackRate; }

  // Sleep
  function setSleepMinutes(min) { cancelSleep(); sleepDeadline = Date.now() + min * 60000; startSleepTick(); }
  function setSleepEndOfChapter() { cancelSleep(); sleepEOC = true; hooks.onSleepTick && hooks.onSleepTick(-1); }
  function cancelSleep() { sleepDeadline = 0; sleepEOC = false; stopSleepTick(); hooks.onSleepTick && hooks.onSleepTick(null); }
  function startSleepTick() {
    stopSleepTick();
    if (!sleepDeadline && !sleepEOC) return;
    if (sleepEOC) { hooks.onSleepTick && hooks.onSleepTick(-1); return; }
    const tick = () => {
      const left = sleepDeadline - Date.now();
      if (left <= 0) { cancelSleep(); pause(); return; }
      hooks.onSleepTick && hooks.onSleepTick(left);
      sleepTickTimer = setTimeout(tick, 1000);
    };
    tick();
  }
  function stopSleepTick() { if (sleepTickTimer) { clearTimeout(sleepTickTimer); sleepTickTimer = null; } }

  function setPlayState() { hooks.onPlayStateChange && hooks.onPlayStateChange(isPlaying, isBuffering); }
  function setBuffering(b) { if (isBuffering === b) return; isBuffering = b; setPlayState(); }
  function getState() {
    return {
      sentenceIdx: currentSentenceIdx,
      totalSentences: sentences.length,
      chunkIdx: currentChunkIdx,
      totalChunks: chunks.length,
      isPlaying, isBuffering, playbackRate,
      sleepDeadline, sleepEOC,
      currentSentence: sentences[currentSentenceIdx] || null,
      moodEnabled,
    };
  }

  function chapterOfCurrent() {
    const s = sentences[currentSentenceIdx];
    return s ? s.chapterIndex : 0;
  }
  function jumpToChapterIndex(chapterIdx) {
    const idx = sentences.findIndex(s => s.chapterIndex === chapterIdx);
    if (idx >= 0) jumpToSentence(idx);
  }
  function nextChapter() { jumpToChapterIndex(chapterOfCurrent() + 1); }
  function prevChapter() {
    const c = chapterOfCurrent();
    // If more than a few sentences into current chapter, jump to its start first.
    const chapterStartIdx = sentences.findIndex(s => s.chapterIndex === c);
    if (currentSentenceIdx - chapterStartIdx > 2) {
      jumpToSentence(chapterStartIdx);
    } else {
      jumpToChapterIndex(c - 1);
    }
  }

  return {
    loadBook, ensureLibLoaded, isVoiceDownloaded, downloadVoice,
    play, pause, toggle, skipForward, skipBackward,
    jumpToSentence, jumpToParagraph, setSpeed, getSpeed,
    setSleepMinutes, setSleepEndOfChapter, cancelSleep,
    getState, setMoodEnabled, setVoice, getVoice,
    nextChapter, prevChapter,
    hooks,
    // test utilities
    splitTextIntoSentences,
    _buildChunks: buildChunks,
  };
})();
