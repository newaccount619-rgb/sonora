/**
 * Sonora — audio player & TTS engine (Step 2).
 *
 * Responsibilities:
 *  - Split the current book's chapter text into sentences, mapped back to
 *    paragraph indices so the reader can highlight them.
 *  - Lazy-load the Piper WASM library + voice.
 *  - Keep an audio queue of pre-synthesised sentences a few ahead.
 *  - Play sentences in order via ONE reused <audio> element (required for iOS).
 *  - Expose play / pause / skip / speed / sleep-timer.
 *
 * External (loaded via import map / dynamic ESM):
 *   @diffusionstudio/vits-web ⇒ ./vits-web.js
 *   onnxruntime-web            ⇒ CDN (configured in index.html importmap)
 */
const Player = (() => {

  // -------- Config --------
  const VOICE_ID       = 'en_US-amy-medium';
  const LOOKAHEAD      = 3;                    // sentences to pre-synthesize
  const SKIP_SENTENCES = 2;                    // approx 10-15s at 1×

  // Tiny silent WAV (for iOS audio unlock); 100ms, 8kHz mono.
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEAQB8AAEAfAAABAAgAAABmYWN0BAAAAAAAAABkYXRhAAAAAA==';

  // -------- State --------
  let tts = null;              // loaded vits-web module

  let currentBook = null;
  let sentences = [];          // [{ text, paraIndex, chapterIndex, charsStart, charsEnd }]
  let currentSentenceIdx = 0;

  let isPlaying = false;
  let isPaused  = false;       // user pressed pause
  let isBuffering = false;

  let audioEl = null;          // the single reused Audio element
  let audioQueue = new Map();  // idx -> { url }  (synth cache)
  let synthInFlight = new Set();

  let playbackRate = 1.0;

  // Sleep timer
  let sleepDeadline = 0;       // ms timestamp; 0 = off
  let sleepEOC = false;        // end-of-chapter mode
  let sleepTickTimer = null;

  // Hooks (set by app.js)
  const hooks = {
    onSentenceChange: null,     // (sentenceIdx, sentence) => void
    onPlayStateChange: null,    // (isPlaying, isBuffering) => void
    onSleepTick: null,          // (msRemaining | null) => void
    onDownloadProgress: null,   // (fraction, status) => void
    onReady: null,              // () => void   when book is loaded
    onEnd: null,                // () => void   reached end of chapter/book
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
        // Peek ahead (no mutation): past any trailing quotes/parens.
        let j = i + 1;
        while (j < n && /[)"'""”’]/.test(text[j])) j++;
        // Skip whitespace.
        let ws = j;
        while (ws < n && /\s/.test(text[ws])) ws++;
        if (ws >= n) {
          // End of text — absorb everything remaining after i into buf.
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
            // Include any trailing quotes in current sentence.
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

  // Build full sentence list for the book, mapping to paragraph + chapter index.
  function buildSentences(book, chapters, paragraphs) {
    const result = [];
    const chapterOfPara = new Map();
    for (let i = 0; i < paragraphs.length; i++) {
      // Find chapter whose paraIndex <= i
      let ch = 0;
      for (let c = chapters.length - 1; c >= 0; c--) {
        if (chapters[c].paraIndex <= i) { ch = c; break; }
      }
      chapterOfPara.set(i, ch);
    }
    paragraphs.forEach((paraText, paraIdx) => {
      const sents = splitTextIntoSentences(paraText);
      for (const s of sents) {
        result.push({
          text: s,
          paraIndex: paraIdx,
          chapterIndex: chapterOfPara.get(paraIdx) || 0,
        });
      }
    });
    return result;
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
    try {
      await ensureLibLoaded();
      const list = await tts.stored();
      return list.includes(VOICE_ID);
    } catch {
      return false;
    }
  }

  async function downloadVoice(onProgress) {
    await ensureLibLoaded(onProgress);
    // tts.download accepts a progress callback: {url, total, loaded}
    await tts.download(VOICE_ID, (p) => {
      if (p && p.total) {
        onProgress && onProgress(p.loaded / p.total, 'Downloading voice…');
      }
    });
    onProgress && onProgress(1, 'Done');
  }

  // =========================================================================
  // Book load
  // =========================================================================
  function loadBook({ book, chapters, paragraphs, startAt = 0 }) {
    currentBook = book;
    sentences = buildSentences(book, chapters, paragraphs);
    currentSentenceIdx = clampSentence(startAt);
    hooks.onReady && hooks.onReady();
  }

  function clampSentence(idx) {
    return Math.max(0, Math.min(idx, sentences.length - 1));
  }

  // =========================================================================
  // Audio queue
  // =========================================================================
  function ensureAudioEl() {
    if (audioEl) return;
    audioEl = new Audio();
    audioEl.preload = 'auto';
    audioEl.addEventListener('ended', onAudioEnded);
    audioEl.addEventListener('error', (e) => {
      console.error('Audio error', e);
    });
  }

  async function synthesize(idx) {
    const s = sentences[idx];
    if (!s) return null;
    try {
      const wav = await tts.predict({ text: s.text, voiceId: VOICE_ID });
      return URL.createObjectURL(wav);
    } catch (err) {
      console.error('Synthesize failed', idx, err);
      return null;
    }
  }

  function kickSynthesizer() {
    if (!isPlaying) return;
    for (let i = 0; i < LOOKAHEAD; i++) {
      const target = currentSentenceIdx + i;
      if (target >= sentences.length) break;
      if (audioQueue.has(target)) continue;
      if (synthInFlight.has(target)) continue;
      synthInFlight.add(target);
      synthesize(target).then(url => {
        synthInFlight.delete(target);
        if (url) {
          audioQueue.set(target, { url });
          // If we were waiting on this one, play it.
          if (isPlaying && !isPaused && target === currentSentenceIdx && audioEl.paused) {
            playCurrent();
          }
        }
      });
    }
  }

  function cleanupQueueBefore(keepFromIdx) {
    for (const [idx, entry] of audioQueue.entries()) {
      if (idx < keepFromIdx - 1) {   // keep one back for seek-rewind
        URL.revokeObjectURL(entry.url);
        audioQueue.delete(idx);
      }
    }
  }

  function playCurrent() {
    const entry = audioQueue.get(currentSentenceIdx);
    if (!entry) {
      setBuffering(true);
      kickSynthesizer();
      return;
    }
    setBuffering(false);
    audioEl.src = entry.url;
    audioEl.playbackRate = playbackRate;
    audioEl.play().catch(err => {
      console.error('play() failed', err);
    });
    hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
    kickSynthesizer();
  }

  function onAudioEnded() {
    // Sleep timer: end-of-chapter check.
    if (sleepEOC) {
      const next = currentSentenceIdx + 1;
      if (next >= sentences.length ||
          sentences[next].chapterIndex !== sentences[currentSentenceIdx].chapterIndex) {
        cancelSleep();
        pause();
        return;
      }
    }
    // Sleep timer: deadline check.
    if (sleepDeadline && Date.now() >= sleepDeadline) {
      cancelSleep();
      pause();
      return;
    }
    currentSentenceIdx++;
    if (currentSentenceIdx >= sentences.length) {
      pause();
      hooks.onEnd && hooks.onEnd();
      return;
    }
    cleanupQueueBefore(currentSentenceIdx);
    playCurrent();
  }

  // =========================================================================
  // Public controls
  // =========================================================================
  async function play() {
    if (!sentences.length) return;
    ensureAudioEl();
    // iOS unlock: play silent audio inside the user gesture so later .play()
    // calls for real sentences are allowed.
    if (audioEl.paused && !audioEl.src) {
      audioEl.src = SILENT_WAV;
      audioEl.play().then(() => audioEl.pause()).catch(()=>{});
    }
    if (!tts || !(await isVoiceDownloaded())) {
      throw new Error('Voice not ready');
    }
    isPlaying = true;
    isPaused  = false;
    setPlayState();
    if (audioEl.paused || !audioEl.src || audioEl.src === SILENT_WAV) {
      playCurrent();
    } else {
      audioEl.playbackRate = playbackRate;
      audioEl.play();
    }
    startSleepTick();
  }

  function pause() {
    isPlaying = false;
    isPaused = true;
    if (audioEl) audioEl.pause();
    setBuffering(false);
    setPlayState();
    stopSleepTick();
  }

  function toggle() { return isPlaying ? pause() : play(); }

  function skipForward() {
    jumpToSentence(currentSentenceIdx + SKIP_SENTENCES);
  }
  function skipBackward() {
    jumpToSentence(currentSentenceIdx - SKIP_SENTENCES);
  }

  function jumpToSentence(idx) {
    currentSentenceIdx = clampSentence(idx);
    cleanupQueueBefore(currentSentenceIdx);
    if (isPlaying) {
      if (audioEl) audioEl.pause();
      playCurrent();
    } else {
      hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
    }
  }

  function jumpToParagraph(paraIdx) {
    // First sentence whose paraIndex === paraIdx.
    const idx = sentences.findIndex(s => s.paraIndex === paraIdx);
    if (idx >= 0) jumpToSentence(idx);
  }

  function setSpeed(rate) {
    playbackRate = Math.max(0.5, Math.min(2.5, Number(rate) || 1.0));
    if (audioEl) audioEl.playbackRate = playbackRate;
  }

  function getSpeed() { return playbackRate; }

  // =========================================================================
  // Sleep timer
  // =========================================================================
  function setSleepMinutes(min) {
    cancelSleep();
    sleepDeadline = Date.now() + min * 60000;
    startSleepTick();
  }
  function setSleepEndOfChapter() {
    cancelSleep();
    sleepEOC = true;
    hooks.onSleepTick && hooks.onSleepTick(-1);  // -1 marks EOC mode
  }
  function cancelSleep() {
    sleepDeadline = 0;
    sleepEOC = false;
    stopSleepTick();
    hooks.onSleepTick && hooks.onSleepTick(null);
  }
  function startSleepTick() {
    stopSleepTick();
    if (!sleepDeadline && !sleepEOC) return;
    if (sleepEOC) {
      hooks.onSleepTick && hooks.onSleepTick(-1);
      return;
    }
    const tick = () => {
      const left = sleepDeadline - Date.now();
      if (left <= 0) {
        cancelSleep();
        pause();
        return;
      }
      hooks.onSleepTick && hooks.onSleepTick(left);
      sleepTickTimer = setTimeout(tick, 1000);
    };
    tick();
  }
  function stopSleepTick() {
    if (sleepTickTimer) { clearTimeout(sleepTickTimer); sleepTickTimer = null; }
  }

  // =========================================================================
  // Internals
  // =========================================================================
  function setPlayState() {
    hooks.onPlayStateChange && hooks.onPlayStateChange(isPlaying, isBuffering);
  }
  function setBuffering(b) {
    if (isBuffering === b) return;
    isBuffering = b;
    setPlayState();
  }

  function getState() {
    return {
      sentenceIdx: currentSentenceIdx,
      totalSentences: sentences.length,
      isPlaying,
      isBuffering,
      playbackRate,
      sleepDeadline,
      sleepEOC,
      currentSentence: sentences[currentSentenceIdx] || null,
    };
  }

  // =========================================================================
  // API
  // =========================================================================
  return {
    // lifecycle
    loadBook,
    // loader
    ensureLibLoaded,
    isVoiceDownloaded,
    downloadVoice,
    // transport
    play, pause, toggle,
    skipForward, skipBackward,
    jumpToSentence, jumpToParagraph,
    setSpeed, getSpeed,
    // sleep
    setSleepMinutes, setSleepEndOfChapter, cancelSleep,
    // info
    getState,
    // hooks
    hooks,
    // util
    splitTextIntoSentences,   // exported for tests
  };
})();
