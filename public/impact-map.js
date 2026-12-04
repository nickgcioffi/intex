// Build the interactive map from the point data rendered into the page by Express.
(() => {
  const container = document.getElementById('impact-map');
  const leaflet = window.L;
  if (!container || !leaflet) return;

  const points = JSON.parse(container.dataset.points);
  const fallback = document.querySelector('.map-fallback');
  const controls = document.querySelector('.map-controls');
  container.hidden = false;
  document.getElementById('impact-map-note').hidden = false;
  fallback.textContent = '';

  const map = leaflet.map(container, { scrollWheelZoom: false, zoomControl: false, zoomAnimation: false, fadeAnimation: false });
  map.setView([-9.3, 160.2], 6);
  const tiles = leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  tiles.on('tileerror', () => {
    if (!fallback.textContent) {
      fallback.textContent = 'Some map tiles couldn’t load. You can still browse the location list.';
    }
  });
  tiles.addTo(map);

  // Provide single-click and single-tap alternatives to dragging the map.
  const panOffsets = { north: [0, -80], west: [-80, 0], east: [80, 0], south: [0, 80] };
  for (const button of controls.querySelectorAll('[data-map-pan]')) {
    button.addEventListener('click', () => {
      map.closePopup();
      map.panBy(panOffsets[button.dataset.mapPan], { animate: false });
    });
  }
  const zoomIn = document.getElementById('map-zoom-in');
  const zoomOut = document.getElementById('map-zoom-out');
  function updateZoomControls() {
    zoomIn.setAttribute('aria-disabled', String(map.getZoom() >= map.getMaxZoom()));
    zoomOut.setAttribute('aria-disabled', String(map.getZoom() <= map.getMinZoom()));
  }
  for (const [button, step] of [[zoomIn, 1], [zoomOut, -1]]) {
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      map.closePopup();
      map.setZoom(map.getZoom() + step, { animate: false });
    });
  }
  map.on('zoomend', updateZoomControls);
  updateZoomControls();
  controls.hidden = false;

  const markerIcon = leaflet.divIcon({ className: 'map-marker', iconSize: [32, 32], iconAnchor: [16, 16] });
  const showLocations = new Map();
  for (const point of points) {
    // Build popup text with DOM nodes so the point values are displayed as text.
    const content = document.createElement('div');
    content.className = 'map-popup';
    content.tabIndex = -1;
    content.setAttribute('role', 'group');
    content.setAttribute('aria-label', point.name);
    const heading = document.createElement('div');
    heading.className = 'map-popup-heading';
    const title = document.createElement('strong');
    title.textContent = point.name;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Close location details');
    heading.append(title, closeButton);
    const community = document.createElement('div');
    community.textContent = point.community;
    content.append(heading, community);
    if (point.summary) {
      const summary = document.createElement('p');
      summary.textContent = point.summary;
      content.append(summary);
    }
    const link = document.createElement('a');
    link.href = point.detailUrl;
    link.textContent = 'Learn more';
    link.setAttribute('aria-label', `Learn more about ${point.name}`);
    content.append(link);

    const marker = leaflet.marker([point.latitude, point.longitude], { icon: markerIcon }).addTo(map);
    const pin = marker.getElement();
    pin.setAttribute('aria-label', point.name);
    pin.addEventListener('focus', () => marker.setZIndexOffset(1000));
    pin.addEventListener('blur', () => marker.setZIndexOffset(0));

    const popup = leaflet.popup({ closeButton: false, closeOnEscapeKey: false, closeOnClick: false,
      offset: [0, -16], autoPan: false })
      .setLatLng(marker.getLatLng()).setContent(content);
    let opener;
    function closeLocation() {
      popup.close();
      opener.focus();
    }
    closeButton.addEventListener('click', closeLocation);
    content.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeLocation();
    });

    function showLocation(trigger) {
      opener = trigger;
      map.closePopup();
      map.setView(marker.getLatLng(), Math.max(map.getZoom(), 12), { animate: false });
      popup.openOn(map);
      // Fit the popup before focusing it so the map never clips the focused element.
      const top = container.getBoundingClientRect().top + 12;
      const popupTop = popup.getElement().getBoundingClientRect().top;
      map.panBy([0, Math.min(0, popupTop - top)], { animate: false });
      if (trigger !== pin) controls.parentElement.scrollIntoView({ block: 'start', behavior: 'instant' });
      content.scrollTop = 0;
      content.focus();
    }
    marker.on('click', () => showLocation(pin));
    pin.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      showLocation(pin);
    });
    showLocations.set(point.key, showLocation);
  }
  // Frame the visible points without zooming in too far.
  if (points.length) {
    const bounds = leaflet.latLngBounds(points.map(point => [point.latitude, point.longitude]));
    map.fitBounds(bounds, { padding: [32, 32], maxZoom: 9 });
  }

  // Connect each card's map button to its matching marker.
  for (const button of document.querySelectorAll('[data-map-show]')) {
    const showLocation = showLocations.get(button.dataset.mapShow);
    if (!showLocation) continue;
    button.hidden = false;
    button.addEventListener('click', () => showLocation(button));
  }
})();
