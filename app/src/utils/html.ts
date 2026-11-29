export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatInlineMarkdown(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

/**
 * Rendu Markdown léger et sécurisé (échappement HTML avant transformation)
 * sans aucune dépendance externe pour préserver la taille minimale de l'app.
 */
export function renderMarkdownPreview(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let inList = false;
  let inCode = false;
  const codeBuf: string[] = [];

  const closeList = (): void => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      closeList();
      if (inCode) {
        out.push(`<pre class="v2n-md-code"><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        codeBuf.length = 0;
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(rawLine);
      continue;
    }

    if (!trimmed) {
      closeList();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      out.push(`<h${level}>${formatInlineMarkdown(escapeHtml(headingMatch[2]))}</h${level}>`);
      continue;
    }

    if (trimmed.startsWith('> ')) {
      closeList();
      out.push(`<blockquote>${formatInlineMarkdown(escapeHtml(trimmed.slice(2)))}</blockquote>`);
      continue;
    }

    const checkMatch = trimmed.match(/^-\s+\[([ xX])\]\s+(.+)$/);
    if (checkMatch) {
      if (!inList) {
        out.push('<ul class="v2n-md-list">');
        inList = true;
      }
      const checked = checkMatch[1].toLowerCase() === 'x';
      out.push(
        `<li><input type="checkbox" disabled ${checked ? 'checked' : ''} /> ${formatInlineMarkdown(escapeHtml(checkMatch[2]))}</li>`,
      );
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      if (!inList) {
        out.push('<ul class="v2n-md-list">');
        inList = true;
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(bulletMatch[1]))}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${formatInlineMarkdown(escapeHtml(trimmed))}</p>`);
  }

  closeList();
  if (inCode && codeBuf.length > 0) {
    out.push(`<pre class="v2n-md-code"><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  }
  return out.join('\n');
}
