(() => {
  const menuButton = document.querySelector('[data-nav-toggle]');
  const nav = document.getElementById('primary-nav');
  if (menuButton && nav) {
    const isOpen = () => menuButton.getAttribute('aria-expanded') === 'true';
    const setOpen = (open) => {
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.querySelector('.sr-only').textContent = open ? 'Close navigation' : 'Open navigation';
      nav.classList.toggle('is-open', open);
    };

    menuButton.addEventListener('click', () => {
      if (isOpen()) {
        setOpen(false);
        menuButton.focus();
      } else {
        setOpen(true);
        nav.querySelector('a')?.focus();
      }
    });
    nav.addEventListener('click', (event) => {
      if (isOpen() && event.target.closest('a')) {
        setOpen(false);
        menuButton.focus();
      }
    });
    document.addEventListener('click', (event) => {
      if (!isOpen() || menuButton.contains(event.target) || nav.contains(event.target)) return;
      const restoreFocus = nav.contains(document.activeElement);
      setOpen(false);
      if (restoreFocus) menuButton.focus({ preventScroll: true });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !isOpen()) return;
      event.preventDefault();
      setOpen(false);
      menuButton.focus();
    });
    document.addEventListener('focusin', (event) => {
      if (isOpen() && !menuButton.contains(event.target) && !nav.contains(event.target)) setOpen(false);
    });
    window.matchMedia('(max-width: 1050px)').addEventListener('change', (event) => {
      if (!event.matches) {
        setOpen(false);
        if (document.activeElement === menuButton) nav.querySelector('a')?.focus();
      } else if (nav.contains(document.activeElement)) {
        menuButton.focus();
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

  document.querySelectorAll('[data-required-checkbox-group]').forEach((group) => {
    const boxes = [...group.querySelectorAll('input[type="checkbox"]')];
    // Native validation can require a single checkbox, so use the first to report a group error.
    const validate = () => boxes[0].setCustomValidity(
      boxes.some((box) => box.checked) ? '' : 'Select at least one pillar.');
    group.addEventListener('change', validate);
    window.addEventListener('pageshow', validate);
    validate();
  });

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
