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

  // Preserve filters and pagination when returning to a public listing.
  const profileBack = document.querySelector('[data-profile-back]');
  if (profileBack && document.referrer) {
    const source = new URL(document.referrer);
    const listings = new Map([
      ['/impact-map', 'Impact Map'],
      ['/impactmap', 'Impact Map'],
      ['/presentation', 'all profiles'],
      ['/businesses', 'businesses'],
      ['/pillar/education', 'education'],
      ['/pillar/basic-needs', 'basic human needs'],
      ['/pillar/job-creation', 'job creation'],
    ]);
    if (source.origin === location.origin && listings.has(source.pathname)) {
      profileBack.href = source.href;
      profileBack.textContent = 'Back to ' + listings.get(source.pathname);
    }
  }

  const backLink = document.querySelector('[data-go-back]');
  backLink?.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (window.history.length <= 1) return;
    event.preventDefault();
    window.history.back();
  });

  // Observe a stable block so a changing digit width cannot retrigger the count.
  const impactCounts = document.querySelectorAll('[data-impact-count]');
  if (impactCounts.length && 'IntersectionObserver' in window) {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const mobile = window.matchMedia('(max-width: 760px), (pointer: coarse)');
    const number = new Intl.NumberFormat('en');
    const animations = new Map();

    const observer = new IntersectionObserver((entries) => {
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        const total = Number(target.dataset.impactCount);
        if (!isIntersecting || reducedMotion.matches) {
          cancelAnimationFrame(animations.get(target));
          animations.delete(target);
          target.textContent = number.format(total);
          continue;
        }
        if (intersectionRatio < 0.5 || animations.has(target)) continue;

        const duration = mobile.matches ? 1500 : 1100;
        let start;
        const tick = (now) => {
          start ??= now;
          const progress = Math.min(1, (now - start) / duration);
          if (progress === 1 || reducedMotion.matches) {
            target.textContent = number.format(total);
            if (!mobile.matches) {
              observer.unobserve(target);
              animations.delete(target);
            }
            return;
          }
          const current = number.format(Math.floor(total * (1 - (1 - progress) ** 2)));
          if (target.textContent !== current) target.textContent = current;
          animations.set(target, requestAnimationFrame(tick));
        };
        animations.set(target, requestAnimationFrame(tick));
      }
    }, { threshold: [0, 0.5] });

    impactCounts.forEach((count) => observer.observe(count));
  }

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
  const projectSelect = document.querySelector('select[name="project"]');
  if (projectSelect) {
    const selectedProject = new URLSearchParams(window.location.search).get('project');
    if (selectedProject && [...projectSelect.options].some((option) => option.value === selectedProject)) projectSelect.value = selectedProject;
  }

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
