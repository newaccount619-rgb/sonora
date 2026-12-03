/**
 * Sonora mood engine (Step 6).
 *
 * Classifies a sentence into a mood from textual clues, and returns Piper
 * synthesis params that change speed, liveliness, and loudness — but not pitch.
 *
 * Piper's "scales" = [noise_scale, length_scale, noise_w].
 *   - length_scale > 1 → slower   | < 1 → faster   (no pitch change)
 *   - noise_scale  larger → more varied/lively prosody
 *   - noise_w      larger → more varied phoneme durations
 * Loudness is applied post-synthesis as a linear gain.
 */
const Mood = (() => {

  // Per-mood params. Numbers tuned to be audible but not overdone.
  const SETTINGS = {
    neutral:  { length: 1.00, noise: 0.667, noiseW: 0.80, gain: 1.00 },
    whisper:  { length: 1.15, noise: 0.50,  noiseW: 0.70, gain: 0.55 },
    sad:      { length: 1.18, noise: 0.55,  noiseW: 0.78, gain: 0.82 },
    happy:    { length: 0.97, noise: 0.72,  noiseW: 0.85, gain: 1.00 },
    excited:  { length: 0.92, noise: 0.85,  noiseW: 0.90, gain: 1.00 },
    angry:    { length: 0.95, noise: 0.78,  noiseW: 0.85, gain: 1.00 },
    scared:   { length: 1.02, noise: 0.80,  noiseW: 0.85, gain: 1.00 },
  };

  // Keyword banks — ordered roughly by evidence strength.
  const RE_WHISPER = /\b(whisper(s|ed|ing)?|murmur(s|ed|ing)?|mutter(s|ed|ing)?|breath(ed|ing)?|under\s+(his|her|their|my)\s+breath|softly|quietly)\b/i;
  const RE_EXCITED = /\b(yell(s|ed|ing)?|shout(s|ed|ing)?|exclaim(s|ed|ing)?|cried\s+out|screamed|cheered|laughed|burst(ed|ing)?\s+out)\b/i;
  const RE_SAD     = /\b(sobb?(ed|ing)?|wept|crying|cried|sighed|tear(s|y|ed)?|mourn(s|ed|ing)?|weep(ing|s)?|grief|lament(s|ed|ing)?)\b/i;
  const RE_ANGRY   = /\b(angrily|furious(ly)?|snapped|growled|hiss(ed|ing)?|raged|snarled|barked|glared|grumbled)\b/i;
  const RE_SCARED  = /\b(afraid|scared|trembl(ed|ing)?|shaking|terrified|frighten(ed|ing)?|petrified|panic|dread)\b/i;

  /**
   * Detect mood from a single sentence string. Returns a key of SETTINGS.
   */
  function detect(sentence) {
    if (!sentence) return 'neutral';
    const t = sentence.toLowerCase();

    // Strong lexical signals first.
    if (RE_WHISPER.test(t)) return 'whisper';
    if (RE_SAD.test(t))     return 'sad';
    if (RE_ANGRY.test(t))   return 'angry';
    if (RE_SCARED.test(t))  return 'scared';
    if (RE_EXCITED.test(t)) return 'excited';

    // Punctuation hints.
    const bangs = (sentence.match(/!/g) || []).length;
    if (bangs >= 2) return 'excited';
    if (bangs === 1) {
      // One ! → "happy" (lighter than excited).
      return 'happy';
    }

    return 'neutral';
  }

  function paramsFor(mood) {
    return SETTINGS[mood] || SETTINGS.neutral;
  }

  /**
   * Build the Piper scales array for a mood.
   * Order must match Piper's expected [noise_scale, length_scale, noise_w].
   */
  function scalesFor(mood) {
    const p = paramsFor(mood);
    return [p.noise, p.length, p.noiseW];
  }

  function gainFor(mood) {
    return paramsFor(mood).gain;
  }

  return { SETTINGS, detect, paramsFor, scalesFor, gainFor };
})();
