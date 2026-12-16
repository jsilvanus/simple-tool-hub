/* global document, window */
(function () {
  const storageKey = 'toolhub-view';
  const allowed = new Set(['cards', 'compact', 'list']);
  const saved = localStorage.getItem(storageKey);
  const initial = allowed.has(saved) ? saved : 'cards';

  function setView(view) {
    document.querySelectorAll('.cards').forEach((list) => { list.dataset.view = view; });
    document.querySelectorAll('.view-button').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });
    localStorage.setItem(storageKey, view);
  }

  setView(initial);
  document.querySelectorAll('.view-button').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view));
  });

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }

  document.querySelectorAll('.mcp-copy').forEach((button) => {
    button.addEventListener('click', async () => {
      const address = new URL(button.dataset.mcpUrl, window.location.origin).toString();
      try {
        await copyText(address);
        const label = button.querySelector('.copy-label');
        if (label) {
          label.textContent = 'Copied!';
          setTimeout(() => { label.textContent = 'Copy MCP address'; }, 1800);
        }
      } catch {
        const label = button.querySelector('.copy-label');
        if (label) label.textContent = 'Copy failed';
      }
    });
  });
})();
