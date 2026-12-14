/* A route message's formatting, written once and sent the way each app wants it.

   The message box takes a small, forgiving markup:
     **bold** or *bold*      bold (Slack's single stars work too)
     _italic_                italic (snake_case words are left alone)
     [words](https://…)      a link; Slack's <https://…|words> works too
     \*  \_  \[  \\          a literal character
   Values filled in from an event ({{ device.name }}) are escaped first
   (escape()), so a serial like C02_X_Y is never read as formatting.

     parse(text)    → nodes: strings, { b: nodes }, { i: nodes }, { a: url, c: nodes }
     toSlack(text)  Slack mrkdwn          toTeams(text)    Markdown for an Adaptive Card
     toHtml(text)   HTML (email)          toDiscord(text)  Discord Markdown
     toPushover(text) Pushover's HTML     toPlain(text)    no formatting (ntfy, PagerDuty, HTTP)
     escape(text)   the text, with every character that could be read as formatting escaped

   Loaded by the page (as a plain script: window.MDMLensMarkup) and by the
   server (require). No DOM or Node APIs. */
(function () {
  const ESC = '\\*_[]<>';
  const URL_RE = /^(https?:\/\/|mailto:)[^\s<>"]+$/i;
  const word = c => !!c && /[\p{L}\p{N}]/u.test(c);
  const escape = text => String(text ?? '').replace(/[\\*_[\]<>]/g, '\\$&');

  // The index of the next unescaped `delim` on this line at or after `from`, or -1.
  function close(s, from, delim) {
    for (let i = from; i < s.length; i++) {
      if (s[i] === '\n') return -1;
      if (s[i] === '\\' && ESC.includes(s[i + 1] || '')) { i++; continue; }
      if (s.startsWith(delim, i)) return i;
    }
    return -1;
  }
  const tight = c => c.length > 0 && !/^\s|\s$/.test(c);

  function parse(src) {
    const s = String(src ?? ''), out = [];
    let text = '';
    const push = node => { if (text) out.push(text); text = ''; out.push(node); };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\\' && ESC.includes(s[i + 1] || '')) { text += s[++i]; continue; }
      if (c === '*' && s[i + 1] === '*') {
        const j = close(s, i + 2, '**');
        if (j > 0 && tight(s.slice(i + 2, j))) { push({ b: parse(s.slice(i + 2, j)) }); i = j + 1; continue; }
      }
      if (c === '*' && s[i + 1] !== '*' && !word(s[i - 1])) {
        const j = close(s, i + 1, '*');
        if (j > 0 && s[j + 1] !== '*' && !word(s[j + 1]) && tight(s.slice(i + 1, j))) { push({ b: parse(s.slice(i + 1, j)) }); i = j; continue; }
      }
      if (c === '_' && !word(s[i - 1])) {
        const j = close(s, i + 1, '_');
        if (j > 0 && !word(s[j + 1]) && tight(s.slice(i + 1, j))) { push({ i: parse(s.slice(i + 1, j)) }); i = j; continue; }
      }
      if (c === '[') {
        const j = close(s, i + 1, '](');
        const k = j > 0 ? s.indexOf(')', j + 2) : -1;
        const url = k > 0 ? s.slice(j + 2, k).trim() : '';
        if (k > 0 && URL_RE.test(url) && j > i + 1) { push({ a: url, c: parse(s.slice(i + 1, j)) }); i = k; continue; }
      }
      if (c === '<') {
        const m = /^<((?:https?:\/\/|mailto:)[^\s|<>]+)(?:\|([^<>\n]*))?>/i.exec(s.slice(i));
        if (m) { push({ a: m[1], c: m[2] ? parse(m[2]) : [m[1]] }); i += m[0].length - 1; continue; }
      }
      text += c;
    }
    if (text) out.push(text);
    return out;
  }

  const plainOf = nodes => nodes.map(n => (typeof n === 'string' ? n : plainOf(n.b || n.i || n.c))).join('');
  function render(text, r) {
    const walk = nodes => nodes.map(n => {
      if (typeof n === 'string') return r.text(n);
      if (n.b) return r.b(walk(n.b));
      if (n.i) return r.i(walk(n.i));
      return r.a(n.a, walk(n.c), plainOf(n.c));
    }).join('');
    return walk(parse(text));
  }

  const slackText = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Discord honours backslash escapes, so a literal star from an event value stays literal.
  // (Teams cards may show the backslash, and leave snake_case alone anyway, so they get none.)
  const md = t => t.replace(/[\\*_[\]`~]/g, '\\$&');

  const toSlack = text => render(text, {
    text: slackText, b: x => `*${x}*`, i: x => `_${x}_`,
    a: (url, x) => `<${url}|${x.replace(/\|/g, '¦')}>`,
  });
  const toTeams = text => render(text, { text: t => t, b: x => `**${x}**`, i: x => `_${x}_`, a: (url, x) => `[${x}](${url})` });
  const toDiscord = text => render(text, { text: md, b: x => `**${x}**`, i: x => `_${x}_`, a: (url, x) => `[${x}](<${url}>)` });
  const toHtml = text => render(text, {
    text: t => html(t).replace(/\n/g, '<br>\n'), b: x => `<b>${x}</b>`, i: x => `<i>${x}</i>`,
    a: (url, x) => `<a href="${html(url)}">${x}</a>`,
  });
  const toPushover = text => render(text, { text: html, b: x => `<b>${x}</b>`, i: x => `<i>${x}</i>`, a: (url, x) => `<a href="${html(url)}">${x}</a>` });
  const toPlain = text => render(text, { text: t => t, b: x => x, i: x => x, a: (url, x, words) => (words === url ? url : `${x} (${url})`) });

  const api = { parse, escape, toSlack, toTeams, toDiscord, toHtml, toPushover, toPlain };
  if (typeof window !== 'undefined') window.MDMLensMarkup = api;
  else if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
