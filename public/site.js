// Add shared behavior to the public navigation, homepage, and forms when those elements exist.
(() => {
  const menuButton = document.querySelector('[data-nav-toggle]');
  const nav = document.getElementById('primary-nav');
  if (menuButton && nav) {
    const dropdowns = [...nav.querySelectorAll('[data-nav-dropdown]')];
    const closeDropdowns = (target = null) => {
      dropdowns.forEach((dropdown) => {
        if (dropdown.open && !dropdown.contains(target)) dropdown.open = false;
      });
    };
    const isOpen = () => menuButton.getAttribute('aria-expanded') === 'true';
    // Update the menu's visual state and the aria-expanded state used by assistive technology.
    const setOpen = (open) => {
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.querySelector('.sr-only').textContent = open ? 'Close navigation' : 'Open navigation';
      nav.classList.toggle('is-open', open);
      if (!open) closeDropdowns();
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
      closeDropdowns(event.target);
      if (!isOpen() || menuButton.contains(event.target) || nav.contains(event.target)) return;
      const restoreFocus = nav.contains(document.activeElement);
      setOpen(false);
      if (restoreFocus) menuButton.focus({ preventScroll: true });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const dropdown = dropdowns.find((item) => item.open);
      if (dropdown) {
        event.preventDefault();
        dropdown.open = false;
        dropdown.querySelector('summary').focus();
        return;
      }
      if (!isOpen()) return;
      event.preventDefault();
      setOpen(false);
      menuButton.focus();
    });
    document.addEventListener('focusin', (event) => {
      closeDropdowns(event.target);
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

  const backLink = document.querySelector('[data-go-back]');
  backLink?.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (window.history.length <= 1) return;
    event.preventDefault();
    window.history.back();
  });

  // Track which pillar card is closest to the current scroll position.
  const pillarGrid = document.querySelector('.home-pillars .pillar-grid');
  if (pillarGrid) {
    const cards = [...pillarGrid.querySelectorAll('.pillar-card')];
    const pageLinks = [...document.querySelectorAll('.home-pillar-pages a')];
    const cardPosition = (card) => Math.min(
      card.offsetLeft - cards[0].offsetLeft,
      pillarGrid.scrollWidth - pillarGrid.clientWidth,
    );
    const updateCurrentPillar = () => {
      let closest = 0;
      let nearestDistance = Infinity;
      cards.forEach((card, index) => {
        const distance = Math.abs(cardPosition(card) - pillarGrid.scrollLeft);
        if (distance < nearestDistance) {
          closest = index;
          nearestDistance = distance;
        }
      });
      pageLinks.forEach((link, index) => {
        if (index === closest) link.setAttribute('aria-current', 'true');
        else link.removeAttribute('aria-current');
      });
    };

    pageLinks.forEach((link, index) => {
      link.addEventListener('click', (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        pillarGrid.scrollTo({ left: cardPosition(cards[index]) });
      });
    });
    pillarGrid.addEventListener('scroll', updateCurrentPillar, { passive: true });
    new ResizeObserver(updateCurrentPillar).observe(pillarGrid);
    updateCurrentPillar();
  }

  // Prefill the project selector from the URL if the page contains that option.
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

  // Keep preview-only forms local and show the demo confirmation on the page.
  document.querySelectorAll('[data-demo-form]').forEach((form) => {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const message = form.querySelector('[data-form-message]');
      if (message) {
        message.textContent = 'This is a preview. Your information has not been sent.';
        message.hidden = false;
        message.focus();
      }
    });
  });
})();
