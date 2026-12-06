// 安全 Markdown 渲染：原始 HTML 一律按文本显示；链接只允许 http/https/mailto/站内相对地址；
// 图片不自动加载（转成链接）；最后再经 DOMPurify 白名单清洗兜底。

import { Marked, DOMPurify, hljs } from '../vendor/libs.js';
import { isSafeUrl } from './api.js';

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }) { return escapeHtml(text); },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!isSafeUrl(href)) return `<span class="unsafe-link" title="已移除不安全的链接">${inner}</span>`;
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${t} target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
    image({ href, text }) {
      const label = `🖼 ${escapeHtml(text || '图片')}`;
      if (!isSafeUrl(href)) return `<span class="unsafe-link" title="已移除不安全的图片地址">${label}</span>`;
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" class="img-link">${label}</a>`;
    },
    code({ text, lang }) {
      const language = String(lang || '').trim().split(/\s+/)[0].toLowerCase();
      let body;
      if (language && hljs.getLanguage(language)) {
        try { body = hljs.highlight(text, { language, ignoreIllegals: true }).value; } catch { body = escapeHtml(text); }
      } else body = escapeHtml(text);
      const label = escapeHtml(language || 'text');
      return `<div class="code-block"><div class="code-head"><span class="code-lang">${label}</span>` +
        `<button type="button" class="copy-code">复制代码</button></div>` +
        `<pre><code class="hljs language-${label}">${body}</code></pre></div>`;
    },
  },
});

const PURIFY_CFG = {
  ALLOWED_TAGS: ['a', 'p', 'br', 'hr', 'strong', 'em', 'del', 's', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span', 'div', 'button',
    'input', 'sup', 'section', 'kbd'],
  ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'class', 'type', 'align', 'start', 'checked', 'disabled', 'id', 'data-footnote-ref', 'data-footnotes', 'data-footnote-backref'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/(?!\/)|#)/i,
  ALLOW_DATA_ATTR: false,
};

let hooked = false;
function ensureHooks() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      if (!href.startsWith('#')) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
    }
    if (node.tagName === 'INPUT' && node.getAttribute('type') !== 'checkbox') node.remove();
    if (node.tagName === 'INPUT') node.setAttribute('disabled', '');
  });
}

export function renderMarkdown(md) {
  ensureHooks();
  const html = marked.parse(String(md || ''));
  return DOMPurify.sanitize(html, PURIFY_CFG);
}

const EXT_LANG = {
  java: 'java', sql: 'sql', xml: 'xml', yaml: 'yaml', yml: 'yaml', json: 'json',
  py: 'python', js: 'javascript', mjs: 'javascript', ts: 'typescript', sh: 'bash',
  properties: 'ini', conf: 'ini', md: 'markdown', html: 'xml', css: 'css',
};

export function highlightSnippet(codeText, filePath = '') {
  const raw = String(codeText || '');
  const ext = (String(filePath || '').split('.').pop() || '').toLowerCase();
  const lang = EXT_LANG[ext] || '';
  if (lang && hljs.getLanguage(lang)) {
    try {
      return DOMPurify.sanitize(hljs.highlight(raw, { language: lang, ignoreIllegals: true }).value, PURIFY_CFG);
    } catch { /* 回退纯文本 */ }
  }
  return escapeHtml(raw);
}
