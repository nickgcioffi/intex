// Offer clipboard copying when the browser supports it. The status link can also be bookmarked.
const copyStatusButton = document.querySelector('[data-copy-status-link]');
if (copyStatusButton && navigator.clipboard?.writeText) {
  const statusLink = document.querySelector('[data-status-link]');
  const copyMessage = document.querySelector('[data-copy-status-message]');
  copyStatusButton.hidden = false;
  copyStatusButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(statusLink.href);
      copyMessage.textContent = 'Private link copied.';
    } catch {
      copyMessage.textContent = 'Open the status page and bookmark it to save your link.';
    }
  });
}
