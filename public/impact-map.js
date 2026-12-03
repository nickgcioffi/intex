// Build the interactive map from the point data rendered into the page by Express.
(() => {
  const container = document.getElementById('impact-map');
  const leaflet = window.L;
  if (!container || !leaflet) return;

  const points = JSON.parse(container.dataset.points);
  const fallback = container.querySelector('.map-fallback');
  const map = leaflet.map(container, { scrollWheelZoom: false });
  map.setView([-9.3, 160.2], 6);
  const tiles = leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  tiles.on('tileerror', () => {
    fallback.textContent = 'The map could not load. The location list below is still available.';
    fallback.hidden = false;
  });
  tiles.addTo(map);
  fallback.hidden = true;
  container.tabIndex = -1;

  const selectionZoom = 12;
  function zoomToMarker(marker) {
    map.setView(marker.getLatLng(), Math.max(map.getZoom(), selectionZoom));
  }

  // Store markers by record key so a button in the card list can find its point.
  const markers = new Map();
  for (const point of points) {
    // Build popup text with DOM nodes so the point values are displayed as text.
    const popup = document.createElement('div');
    const title = document.createElement('strong');
    const community = document.createElement('div');
    title.textContent = point.name;
    community.textContent = point.community;
    const link = document.createElement('a');
    link.href = point.detailUrl;
    link.textContent = 'Learn more';
    link.setAttribute('aria-label', `Learn more about ${point.name}`);
    popup.append(title, community);
    if (point.summary) {
      const summary = document.createElement('p');
      summary.textContent = point.summary;
      popup.append(summary);
    }
    popup.append(link);

    const marker = leaflet.marker([point.latitude, point.longitude], { alt: point.name })
      .addTo(map);
    marker.on('click', () => zoomToMarker(marker));
    marker.bindPopup(popup);
    markers.set(point.key, marker);
  }
  // Frame the visible points without zooming in too far.
  if (markers.size) {
    const bounds = leaflet.latLngBounds([...markers.values()].map(marker => marker.getLatLng()));
    map.fitBounds(bounds, { padding: [30, 30], maxZoom: 9 });
  }

  // Connect each card's map button to its matching marker.
  for (const button of document.querySelectorAll('[data-map-show]')) {
    const marker = markers.get(button.dataset.mapShow);
    if (!marker) continue;
    button.hidden = false;
    button.addEventListener('click', () => {
      map.closePopup();
      container.scrollIntoView({ block: 'nearest' });
      container.focus({ preventScroll: true });
      zoomToMarker(marker);
      marker.openPopup();
    });
  }
})();
