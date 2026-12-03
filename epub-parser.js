/**
 * EPUB parser — extracts text, chapter list, and cover image.
 *
 * Returns:
 *   {
 *     title: string,
 *     content: string,                  // "\n\n" separated paragraphs
 *     chapters: [{ title, paraIndex }], // paragraph offset where chapter starts
 *     coverDataUrl: string | null       // base64 data URL of cover
 *   }
 */
const EpubParser = (() => {

  async function readContainerRootPath(zip) {
    const containerFile = zip.file('META-INF/container.xml');
    if (!containerFile) throw new Error('EPUB missing META-INF/container.xml');
    const xml = await containerFile.async('text');
    const match = xml.match(/full-path="([^"]+)"/);
    if (!match) throw new Error('Could not find OPF path');
    return match[1];
  }

  function htmlToText(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, nav, header[role="navigation"]').forEach(n => n.remove());
    const blockSelectors = 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, br';
    const body = doc.body || doc.documentElement;
    const chunks = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        chunks.push(node.textContent);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const isBlock = node.matches && node.matches(blockSelectors);
        if (isBlock) chunks.push('\n\n');
        node.childNodes.forEach(walk);
        if (isBlock) chunks.push('\n\n');
      }
    };
    walk(body);
    return chunks.join('')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function extractChapterTitleFromHtml(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    // Prefer first heading
    for (const sel of ['h1', 'h2', 'h3', 'title']) {
      const el = doc.querySelector(sel);
      if (el && el.textContent.trim()) {
        return el.textContent.trim().replace(/\s+/g, ' ').slice(0, 120);
      }
    }
    return null;
  }

  async function findCoverImagePath(zip, opfDoc, manifest, opfBasePath) {
    // Strategy 1: manifest item with properties="cover-image" (EPUB 3).
    const manifestItems = opfDoc.querySelectorAll('manifest > item');
    for (const item of manifestItems) {
      const props = item.getAttribute('properties') || '';
      if (props.split(/\s+/).includes('cover-image')) {
        return opfBasePath + item.getAttribute('href');
      }
    }
    // Strategy 2: <meta name="cover" content="idref"/> (EPUB 2).
    const coverMeta = opfDoc.querySelector('metadata > meta[name="cover"]');
    if (coverMeta) {
      const idref = coverMeta.getAttribute('content');
      if (idref && manifest[idref]) return opfBasePath + manifest[idref];
    }
    // Strategy 3: item id="cover" or id="cover-image".
    for (const id of ['cover', 'cover-image', 'cover-img']) {
      if (manifest[id]) return opfBasePath + manifest[id];
    }
    // Strategy 4: any item with image media-type whose href contains "cover".
    for (const item of manifestItems) {
      const mt = item.getAttribute('media-type') || '';
      const href = item.getAttribute('href') || '';
      if (/^image\//.test(mt) && /cover/i.test(href)) {
        return opfBasePath + href;
      }
    }
    return null;
  }

  async function readCoverDataUrl(zip, path) {
    const f = zip.file(path);
    if (!f) return null;
    const blob = await f.async('blob');
    // Guess MIME.
    const mime = /\.jpe?g$/i.test(path) ? 'image/jpeg'
               : /\.png$/i.test(path)   ? 'image/png'
               : /\.webp$/i.test(path)  ? 'image/webp'
               : /\.gif$/i.test(path)   ? 'image/gif'
               : 'image/jpeg';
    const typed = new Blob([blob], { type: mime });
    // Downscale to max 400px wide to keep DB size sensible.
    try {
      return await downscaleImageToDataUrl(typed, 400);
    } catch (e) {
      // Fallback: raw data URL
      return await blobToDataUrl(typed);
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function downscaleImageToDataUrl(blob, maxWidth) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('Cover load failed'));
        i.src = url;
      });
      let { width, height } = img;
      if (width <= maxWidth) {
        // Still use canvas to normalize; but keep original dims
      } else {
        const scale = maxWidth / width;
        width = maxWidth;
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      return canvas.toDataURL('image/jpeg', 0.82);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function parse(fileBlob) {
    if (typeof JSZip === 'undefined') throw new Error('JSZip library not loaded');
    const zip = await JSZip.loadAsync(fileBlob);
    const opfPath = await readContainerRootPath(zip);
    const opfFile = zip.file(opfPath);
    if (!opfFile) throw new Error('EPUB missing OPF file');
    const opfXml = await opfFile.async('text');
    const parser = new DOMParser();
    const opfDoc = parser.parseFromString(opfXml, 'application/xml');

    // Book title
    let title = '';
    const titleEl = opfDoc.querySelector('metadata > title, metadata > dc\\:title');
    if (titleEl) title = (titleEl.textContent || '').trim();

    // Manifest id -> href
    const manifest = {};
    opfDoc.querySelectorAll('manifest > item').forEach(item => {
      manifest[item.getAttribute('id')] = item.getAttribute('href');
    });

    // Base path for relative hrefs
    const opfBasePath = opfPath.includes('/')
      ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1)
      : '';

    // Spine (ordered chapter file paths + ids)
    const spine = [];
    opfDoc.querySelectorAll('spine > itemref').forEach(ref => {
      const idref = ref.getAttribute('idref');
      if (idref && manifest[idref]) {
        spine.push({ id: idref, path: opfBasePath + manifest[idref] });
      }
    });

    // Paragraph counting must match the renderer's logic:
    //   content.split(/\n{2,}/).map(p => p.replace(/\n/g,' ').trim()).filter(Boolean)
    function countParas(s) {
      return s.split(/\n{2,}/)
              .map(p => p.replace(/\n/g, ' ').trim())
              .filter(Boolean).length;
    }

    // Parse each spine item, tracking paragraph offsets for chapter boundaries.
    const parts = [];
    const chapters = [];
    let paraCountSoFar = 0;
    for (const { id, path } of spine) {
      const f = zip.file(path);
      if (!f) continue;
      const html = await f.async('text');
      const chapterTitle = extractChapterTitleFromHtml(html);
      const text = htmlToText(html);
      if (!text) continue;

      chapters.push({
        title: chapterTitle || `Chapter ${chapters.length + 1}`,
        paraIndex: paraCountSoFar,
      });
      parts.push(text);
      // Count paragraphs that this chapter contributes.
      paraCountSoFar = countParas(parts.join('\n\n'));
    }

    // Try to pull a nicer chapter list from a toc.ncx if present (EPUB 2).
    try {
      const refinedChapters = await refineFromNcx(zip, opfDoc, manifest, opfBasePath, chapters);
      if (refinedChapters && refinedChapters.length) {
        // Only replace if we got at least as many entries.
        if (refinedChapters.length >= chapters.length - 1) {
          // Keep index alignment by keeping original paraIndex but updating titles
          for (let i = 0; i < Math.min(refinedChapters.length, chapters.length); i++) {
            if (refinedChapters[i].title) chapters[i].title = refinedChapters[i].title;
          }
        }
      }
    } catch (_) { /* best effort */ }

    // Extract cover
    let coverDataUrl = null;
    try {
      const coverPath = await findCoverImagePath(zip, opfDoc, manifest, opfBasePath);
      if (coverPath) coverDataUrl = await readCoverDataUrl(zip, coverPath);
    } catch (_) { /* best effort */ }

    return {
      title: title || '',
      content: parts.join('\n\n'),
      chapters,
      coverDataUrl,
    };
  }

  async function refineFromNcx(zip, opfDoc, manifest, opfBasePath, chapters) {
    // Find toc ncx manifest item (EPUB 2).
    let ncxPath = null;
    opfDoc.querySelectorAll('manifest > item').forEach(item => {
      if ((item.getAttribute('media-type') || '').includes('ncx')) {
        ncxPath = opfBasePath + item.getAttribute('href');
      }
    });
    if (!ncxPath) return null;
    const ncxFile = zip.file(ncxPath);
    if (!ncxFile) return null;
    const ncxXml = await ncxFile.async('text');
    const ncxDoc = new DOMParser().parseFromString(ncxXml, 'application/xml');
    const points = ncxDoc.querySelectorAll('navMap > navPoint');
    const list = [];
    points.forEach(pt => {
      const t = pt.querySelector('navLabel > text');
      if (t && t.textContent) {
        list.push({ title: t.textContent.trim().replace(/\s+/g, ' ').slice(0, 120) });
      }
    });
    return list;
  }

  return { parse };
})();
