/**
 * Minimal EPUB parser.
 * An EPUB is a ZIP containing:
 *   - META-INF/container.xml → points to the .opf manifest
 *   - <book>.opf             → lists chapter files in reading order (spine)
 *   - XHTML chapter files    → the actual content
 *
 * For Step 1 we extract plain text and keep chapter boundaries loosely
 * (chapter detection is Step 5's job).
 */
const EpubParser = (() => {
  async function readContainerRootPath(zip) {
    const containerFile = zip.file('META-INF/container.xml');
    if (!containerFile) throw new Error('EPUB missing META-INF/container.xml');
    const xml = await containerFile.async('text');
    const match = xml.match(/full-path="([^"]+)"/);
    if (!match) throw new Error('Could not find OPF path in container.xml');
    return match[1];
  }

  async function readSpineOrder(zip, opfPath) {
    const opfFile = zip.file(opfPath);
    if (!opfFile) throw new Error('EPUB missing OPF file at ' + opfPath);
    const xml = await opfFile.async('text');
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'application/xml');

    // Build manifest id -> href map.
    const manifest = {};
    doc.querySelectorAll('manifest > item').forEach(item => {
      manifest[item.getAttribute('id')] = item.getAttribute('href');
    });

    // Try to extract the book title from metadata.
    let title = '';
    const titleEl = doc.querySelector('metadata > title, metadata > dc\\:title');
    if (titleEl) title = (titleEl.textContent || '').trim();

    // Read spine order.
    const basePath = opfPath.includes('/')
      ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1)
      : '';
    const spine = [];
    doc.querySelectorAll('spine > itemref').forEach(ref => {
      const idref = ref.getAttribute('idref');
      if (idref && manifest[idref]) {
        spine.push(basePath + manifest[idref]);
      }
    });

    return { spine, title };
  }

  function htmlToText(html) {
    // Remove scripts/styles up front, then strip tags.
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, nav, header[role="navigation"]').forEach(n => n.remove());
    // Treat each block element as a paragraph break.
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

  async function parse(fileBlob) {
    if (typeof JSZip === 'undefined') {
      throw new Error('JSZip library not loaded');
    }
    const zip = await JSZip.loadAsync(fileBlob);
    const opfPath = await readContainerRootPath(zip);
    const { spine, title } = await readSpineOrder(zip, opfPath);

    const parts = [];
    for (const path of spine) {
      const f = zip.file(path);
      if (!f) continue;
      const html = await f.async('text');
      const text = htmlToText(html);
      if (text) parts.push(text);
    }
    return {
      title: title || '',
      content: parts.join('\n\n'),
    };
  }

  return { parse };
})();
