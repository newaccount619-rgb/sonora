/**
 * Sonora mood engine — STRONGER settings so changes are audible.
 */
const Mood = (() => {

  // More dramatic ranges. Previous values were too subtle to hear.
  const SETTINGS = {
    neutral:  { length: 1.00, noise: 0.667, noiseW: 0.80, gain: 1.00 },
    whisper:  { length: 1.40, noise: 0.35,  noiseW: 0.60, gain: 0.38 },
    sad:      { length: 1.32, noise: 0.45,  noiseW: 0.75, gain: 0.72 },
    happy:    { length: 0.90, noise: 0.85,  noiseW: 0.95, gain: 1.00 },
    excited:  { length: 0.82, noise: 1.00,  noiseW: 1.05, gain: 1.00 },
    angry:    { length: 0.88, noise: 0.95,  noiseW: 0.95, gain: 1.00 },
    scared:   { length: 0.98, noise: 0.90,  noiseW: 0.95, gain: 1.00 },
  };

  const RE_WHISPER = /\b(whisper(s|ed|ing)?|murmur(s|ed|ing)?|mutter(s|ed|ing)?|breath(ed|ing)?|under\s+(his|her|their|my)\s+breath|softly|quietly)\b/i;
  const RE_EXCITED = /\b(yell(s|ed|ing)?|shout(s|ed|ing)?|exclaim(s|ed|ing)?|cried\s+out|screamed|cheered|laughed|burst(ed|ing)?\s+out)\b/i;
  const RE_SAD     = /\b(sobb?(ed|ing)?|wept|crying|cried|sighed|tear(s|y|ed)?|mourn(s|ed|ing)?|weep(ing|s)?|grief|lament(s|ed|ing)?)\b/i;
  const RE_ANGRY   = /\b(angrily|furious(ly)?|snapped|growled|hiss(ed|ing)?|raged|snarled|barked|glared|grumbled)\b/i;
  const RE_SCARED  = /\b(afraid|scared|trembl(ed|ing)?|shaking|terrified|frighten(ed|ing)?|petrified|panic|dread)\b/i;

  function detect(sentence) {
    if (!sentence) return 'neutral';
    const t = sentence.toLowerCase();
    if (RE_WHISPER.test(t)) return 'whisper';
    if (RE_SAD.test(t))     return 'sad';
    if (RE_ANGRY.test(t))   return 'angry';
    if (RE_SCARED.test(t))  return 'scared';
    if (RE_EXCITED.test(t)) return 'excited';
    const bangs = (sentence.match(/!/g) || []).length;
    if (bangs >= 2) return 'excited';
    if (bangs === 1) return 'happy';
    return 'neutral';
  }

  function paramsFor(mood) { return SETTINGS[mood] || SETTINGS.neutral; }
  function scalesFor(mood) {
    const p = paramsFor(mood);
    return [p.noise, p.length, p.noiseW];
  }
  function gainFor(mood) { return paramsFor(mood).gain; }

  return { SETTINGS, detect, paramsFor, scalesFor, gainFor };
})();
