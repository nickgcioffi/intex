(() => {
  const menuButton = document.querySelector('[data-nav-toggle]');
  const nav = document.getElementById('primary-nav');
  if (menuButton && nav) {
    menuButton.addEventListener('click', () => {
      const open = menuButton.getAttribute('aria-expanded') !== 'true';
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.querySelector('.sr-only').textContent = open ? 'Close navigation' : 'Open navigation';
      nav.classList.toggle('is-open', open);
    });
    nav.addEventListener('click', (event) => {
      if (event.target.closest('a')) {
        menuButton.setAttribute('aria-expanded', 'false');
        menuButton.querySelector('.sr-only').textContent = 'Open navigation';
        nav.classList.remove('is-open');
      }
    });
  }

  const inquiryType = document.querySelector('[name="inquiryType"]');
  if (inquiryType) {
    const selected = new URLSearchParams(window.location.search).get('type');
    if (selected && [...inquiryType.options].some((option) => option.value === selected)) inquiryType.value = selected;
  }

  const projectSelect = document.querySelector('[name="project"]');
  if (projectSelect) {
    const selectedProject = new URLSearchParams(window.location.search).get('project');
    if (selectedProject && [...projectSelect.options].some((option) => option.value === selectedProject)) projectSelect.value = selectedProject;
  }

  document.querySelectorAll('[data-demo-form]').forEach((form) => {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const message = form.querySelector('[data-form-message]');
      if (message) {
        message.textContent = 'This is a site prototype, so your information has not been sent. The inquiry form still needs to be connected.';
        message.hidden = false;
        message.focus();
      }
    });
  });
})();
