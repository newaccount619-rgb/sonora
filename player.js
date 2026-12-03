/**
 * Sonora player — Step 2d: dual audio elements, trim-silence, mood engine.
 *
 * Strategy:
 *   - Two <audio> elements (A/B). While one plays, the other preloads next.
 *   - On 'ended', swap roles (zero-gap handoff).
 *   - Each synthesized WAV is run through AudioUtils.enhanceWav():
 *       strips leading/trailing silence, adds a short fade, and appends
 *       extra pause for paragraph/chapter boundaries.
 *   - When Mood is on, each sentence gets its own Piper scales + gain.
 */
const Player = (() => {

  const VOICE_ID       = 'en_US-amy-medium';
  const LOOKAHEAD      = 3;
  const SKIP_SENTENCES = 2;

  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEAQB8AAEAfAAABAAgAAABmYWN0BAAAAAAAAABkYXRhAAAAAA==';

  // State
  let tts = null;

  let currentBook = null;
  let sentences = [];
  let currentSentenceIdx = 0;

  let isPlaying = false;
  let isBuffering = false;

  // Dual audio
  let audioA = null;
  let audioB = null;
  let currentEl = null;     // the one currently playing / about to play
  let nextEl = null;        // preloading the following sentence
  let nextLoadedIdx = -1;   // which sentenceIdx is loaded in nextEl

  let audioQueue = new Map();  // idx -> { url, gain }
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
    onDownloadProgress: null,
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
    // Note which paragraph starts a new chapter (for pause logic).
    const chapterStartParas = new Set(chapters.map(c => c.paraIndex));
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
    // Mark isLastInChapter — last sentence of the last paragraph in a chapter.
    for (let i = 0; i < result.length; i++) {
      const nextSameChapter = (i + 1 < result.length) &&
        (result[i + 1].chapterIndex === result[i].chapterIndex);
      result[i].isLastInChapter = !nextSameChapter;
    }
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
    resetQueue();
    hooks.onReady && hooks.onReady();
  }

  function clampSentence(idx) {
    return Math.max(0, Math.min(idx, Math.max(sentences.length - 1, 0)));
  }

  function setMoodEnabled(on) {
    const wasOn = moodEnabled;
    moodEnabled = !!on;
    if (wasOn !== moodEnabled) {
      // Flush cached synth so it regenerates with the new mood setting.
      resetQueue();
      kickSynthesizer();
    }
  }

  function resetQueue() {
    for (const [, entry] of audioQueue) {
      try { URL.revokeObjectURL(entry.url); } catch {}
    }
    audioQueue = new Map();
    synthInFlight = new Set();
    nextLoadedIdx = -1;
  }

  // =========================================================================
  // Audio elements (two, alternated)
  // =========================================================================
  function ensureAudioEls() {
    if (audioA && audioB) return;
    audioA = new Audio();
    audioB = new Audio();
    audioA.preload = 'auto';
    audioB.preload = 'auto';
    // When an element ends, advance to next sentence.
    audioA.addEventListener('ended', () => onElEnded(audioA));
    audioB.addEventListener('ended', () => onElEnded(audioB));
    currentEl = audioA;
    nextEl = audioB;
  }

  function swapRoles() {
    const t = currentEl; currentEl = nextEl; nextEl = t;
  }

  // =========================================================================
  // Synthesis (mood-aware, enhanced)
  // =========================================================================
  function trailingPauseMsFor(sentence) {
    // Larger silence at chapter end, moderate at paragraph end, small otherwise.
    // Mood on → more generous pauses (makes prose breathe).
    if (sentence.isLastInChapter)  return moodEnabled ? 1500 : 650;
    if (sentence.isLastInPara)     return moodEnabled ? 500  : 230;
    return moodEnabled ? 160 : 90;
  }

  async function synthesize(idx) {
    const s = sentences[idx];
    if (!s) return null;
    const mood = moodEnabled ? Mood.detect(s.text) : 'neutral';
    const params = moodEnabled ? Mood.paramsFor(mood) : Mood.paramsFor('neutral');
    const scales = moodEnabled ? Mood.scalesFor(mood) : undefined;

    try {
      const raw = await tts.predict({ text: s.text, voiceId: VOICE_ID, scales });
      const enhanced = await AudioUtils.enhanceWav(raw, {
        leadingPadMs: 10,
        trailingPadMs: 20,
        trailingPauseMs: trailingPauseMsFor(s),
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
      const target = currentSentenceIdx + i;
      if (target >= sentences.length) break;
      if (audioQueue.has(target)) continue;
      if (synthInFlight.has(target)) continue;
      synthInFlight.add(target);
      synthesize(target).then(url => {
        synthInFlight.delete(target);
        if (url) {
          audioQueue.set(target, { url });
          // If we were waiting on this exact one to play, kick play.
          if (isPlaying && target === currentSentenceIdx && currentEl && currentEl.paused) {
            playCurrent();
          }
          // Also try to preload next into free element.
          preloadNextIntoFreeEl();
        }
      });
    }
  }

  function preloadNextIntoFreeEl() {
    if (!nextEl) return;
    const target = currentSentenceIdx + 1;
    if (nextLoadedIdx === target) return;
    const entry = audioQueue.get(target);
    if (!entry) return;
    nextEl.src = entry.url;
    nextEl.load();
    nextLoadedIdx = target;
  }

  function cleanupQueueBefore(keepFromIdx) {
    for (const [idx, entry] of audioQueue.entries()) {
      if (idx < keepFromIdx - 1) {
        try { URL.revokeObjectURL(entry.url); } catch {}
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

    // If currentEl already has this sentence loaded (via preload), just play it.
    const needsLoad = !currentEl.src || currentEl.src !== entry.url;
    if (needsLoad) {
      currentEl.src = entry.url;
    }
    currentEl.playbackRate = playbackRate;
    currentEl.play().catch(err => console.error('play() failed', err));
    hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
    kickSynthesizer();
    preloadNextIntoFreeEl();
  }

  function onElEnded(whichEl) {
    // Only honour 'ended' from the element currently playing.
    if (whichEl !== currentEl) return;
    // Sleep: end-of-chapter check.
    if (sleepEOC) {
      const next = currentSentenceIdx + 1;
      if (next >= sentences.length ||
          sentences[next].chapterIndex !== sentences[currentSentenceIdx].chapterIndex) {
        cancelSleep();
        pause();
        return;
      }
    }
    if (sleepDeadline && Date.now() >= sleepDeadline) {
      cancelSleep();
      pause();
      return;
    }
    const prevIdx = currentSentenceIdx;
    currentSentenceIdx++;
    if (currentSentenceIdx >= sentences.length) {
      pause();
      hooks.onEnd && hooks.onEnd();
      return;
    }
    cleanupQueueBefore(currentSentenceIdx);

    // Seamless swap: the "nextEl" ideally has next sentence preloaded.
    if (nextLoadedIdx === currentSentenceIdx) {
      swapRoles();
      nextLoadedIdx = -1;  // the new nextEl is free for the following one
      const entry = audioQueue.get(currentSentenceIdx);
      if (!entry) {
        setBuffering(true);
        kickSynthesizer();
        return;
      }
      setBuffering(false);
      currentEl.playbackRate = playbackRate;
      currentEl.play().catch(err => console.error('play() failed', err));
      hooks.onSentenceChange && hooks.onSentenceChange(currentSentenceIdx, sentences[currentSentenceIdx]);
      kickSynthesizer();
      preloadNextIntoFreeEl();
    } else {
      // Preload missed — fall back to loading into currentEl.
      playCurrent();
    }
  }

  // =========================================================================
  // Public controls
  // =========================================================================
  async function play() {
    if (!sentences.length) return;
    ensureAudioEls();
    // iOS audio unlock — play a silent clip inside the user gesture.
    if (currentEl && (!currentEl.src || currentEl.src === SILENT_WAV)) {
      try {
        currentEl.src = SILENT_WAV;
        await currentEl.play();
        currentEl.pause();
      } catch (e) { /* best effort */ }
    }
    if (!tts || !(await isVoiceDownloaded())) {
      throw new Error('Voice not ready');
    }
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

  function skipForward() { jumpToSentence(currentSentenceIdx + SKIP_SENTENCES); }
  function skipBackward() { jumpToSentence(currentSentenceIdx - SKIP_SENTENCES); }

  function jumpToSentence(idx) {
    const target = clampSentence(idx);
    currentSentenceIdx = target;
    // Clear preload so the next sentence is re-picked.
    nextLoadedIdx = -1;
    cleanupQueueBefore(currentSentenceIdx);
    if (isPlaying) {
      if (currentEl) currentEl.pause();
      playCurrent();
    } else {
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
  function setSleepMinutes(min) {
    cancelSleep();
    sleepDeadline = Date.now() + min * 60000;
    startSleepTick();
  }
  function setSleepEndOfChapter() {
    cancelSleep();
    sleepEOC = true;
    hooks.onSleepTick && hooks.onSleepTick(-1);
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
    if (sleepEOC) { hooks.onSleepTick && hooks.onSleepTick(-1); return; }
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
      isPlaying, isBuffering, playbackRate,
      sleepDeadline, sleepEOC,
      currentSentence: sentences[currentSentenceIdx] || null,
      moodEnabled,
    };
  }

  return {
    loadBook, ensureLibLoaded, isVoiceDownloaded, downloadVoice,
    play, pause, toggle,
    skipForward, skipBackward,
    jumpToSentence, jumpToParagraph,
    setSpeed, getSpeed,
    setSleepMinutes, setSleepEndOfChapter, cancelSleep,
    getState,
    setMoodEnabled,
    hooks,
    // util for tests
    splitTextIntoSentences,
  };
})();
