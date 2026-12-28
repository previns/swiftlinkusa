// The visitor controls the value sent with their quote.
const sources = new Map([
  ['chatgpt.com', 'ChatGPT'], ['chat.openai.com', 'ChatGPT'],
  ['gemini.google.com', 'Gemini'], ['claude.ai', 'Claude'],
  ['grok.com', 'Grok'], ['perplexity.ai', 'Perplexity'],
]);

export function suggestSource() {
  const key = 'swiftlink.source';
  try {
    const from = document.referrer && new URL(document.referrer);
    const tagged = new URLSearchParams(location.search).get('utm_source');
    const tag = tagged?.toLowerCase();
    const source = [...sources.values()].find(name => name.toLowerCase() === tag) ||
      sources.get(tag ?? '') ||
      (from && sources.get(from.hostname.replace(/^www\./, '')));
    if (source) sessionStorage.setItem(key, source);
    else if (from && from.origin !== location.origin) sessionStorage.removeItem(key);
    const saved = sessionStorage.getItem(key);
    const field = document.querySelector<HTMLSelectElement>('#quoteForm #discovery');
    if (field && !field.value && saved && [...sources.values()].includes(saved) &&
        [...field.options].some(option => option.value === saved)) {
      field.value = saved;
    }
  } catch {
    // Blocked session storage must never interrupt the quote flow.
  }
}
