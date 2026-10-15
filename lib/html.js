// HTML helpers for the popup. Every dynamic value interpolated into markup must
// go through escHtml (text) or escAttr (attribute values); setHtml/replaceHtml
// are the only DOM sinks, so a review of HTML injection starts here.

export function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const escAttr = escHtml;

// `html` must be built from constant markup plus escHtml/escAttr'd values.
export function setHtml(el, html) {
  // eslint-disable-next-line no-unsanitized/property -- single audited sink, see header
  el.innerHTML = html;
}

export function replaceHtml(el, html) {
  // eslint-disable-next-line no-unsanitized/property -- single audited sink, see header
  el.outerHTML = html;
}
