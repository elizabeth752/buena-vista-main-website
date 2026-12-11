/* Recovery Reach blog format: numbered sources and inline citations, built at
   render time from the migrated posts. The body copy itself is not edited.

   Sources, in this order of preference:
     1. The post's own "Sources" section (an H2 followed by a list). It moves out
        of the body into the numbered Sources box at the end of the article.
     2. Otherwise, the evidence links already in the body, listed in
        src/data/blog/sources.json with their real titles.
   A post that cites nothing shows no Sources box. Sources are never invented.

   Citations: a body link to source n becomes a superscript n linked to #src-n.
   A link whose text is only a number ("[3]" or "3") is replaced by the
   superscript; a link on a phrase keeps the phrase linked and gets the
   superscript after it. Key Takeaways write [[n]] or [[2, 5]].

   Plain JS (not TS) so the build scripts can import it too. */

const decode = (u) => u.replace(/&amp;/g, '&');
// Compare links without #fragment, protocol, www or trailing slash.
const key = (u) => decode(u).replace(/#.*$/, '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
const linkRe = /<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
const isSourcesHeading = (b) => b.t === 'h2' && /^\s*sources\s*$/i.test(b.html);

export function prepare(post, extra = {}) {
  const i = post.blocks.findIndex(isSourcesHeading);
  let body = post.blocks;
  let sources = [];
  if (i >= 0) {
    body = post.blocks.slice(0, i);
    for (const b of post.blocks.slice(i + 1)) if (b.items) sources.push(...b.items.map((html) => ({ html, url: decode((html.match(/href="([^"]+)"/) || [])[1] || '') })));
  } else if (extra[post.slug]) {
    sources = extra[post.slug].map((s) => ({
      url: s.url,
      html: `${s.by} <a href="${s.url.replace(/&/g, '&amp;')}" target="_blank" rel="noopener noreferrer nofollow">${s.title}</a> ${s.after}`,
    }));
  }
  const urls = sources.map((s) => key(s.url));
  const sup = (n) => `<sup class="bv-cite"><a href="#src-${n}" aria-label="Source ${n}">${n}</a></sup>`;
  const cite = (html) => {
    if (!html || !urls.length) return html;
    let out = html.replace(linkRe, (m, href, text) => {
      const n = urls.indexOf(key(href)) + 1;
      if (!n) return m;
      return /^\s*\[?\s*\d+\s*\]?\s*$/.test(text.replace(/<[^>]+>/g, '')) ? sup(n) : m + sup(n);
    });
    // "[1] [2]" → one superscript "1,2", tight to the word before it
    out = out.replace(/<\/a><\/sup>\s*<sup class="bv-cite">/g, '</a>,');
    return out.replace(/\s+<sup class="bv-cite">/g, '<sup class="bv-cite">');
  };
  const blocks = body.map((b) => ({ ...b, html: cite(b.html), items: b.items?.map(cite), caption: cite(b.caption) }));
  return { blocks, sources };
}

/* [[n]] / [[2, 5]] in Key Takeaways → superscripts, kept only for sources that exist. */
export function citeMarks(text, count) {
  return text.replace(/\s?\[\[(\d+(?:\s*,\s*\d+)*)\]\]/g, (_m, list) => {
    const ns = list.split(',').map((x) => +x.trim()).filter((n) => n >= 1 && n <= count);
    return ns.length ? `<sup class="bv-cite">${ns.map((n) => `<a href="#src-${n}" aria-label="Source ${n}">${n}</a>`).join(',')}</sup>` : '';
  });
}

export const slugify = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
