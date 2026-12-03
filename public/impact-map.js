(() => {
  const container = document.getElementById('impact-map');
  const leaflet = window.L;
  if (!container || !leaflet) return;

  const points = JSON.parse(container.dataset.points);
  const map = leaflet.map(container, { scrollWheelZoom: false });
  map.setView([-9.3, 160.2], 6);
  leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  container.querySelector('.map-fallback').hidden = true;
  container.tabIndex = -1;

  const markers = new Map();
  for (const point of points) {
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
      .addTo(map).bindPopup(popup);
    if (point.photoUrl) {
      marker.once('popupopen', () => {
        const photo = document.createElement('img');
        photo.alt = '';
        photo.width = 240;
        photo.style.height = 'auto';
        photo.src = point.photoUrl;
        const caption = document.createElement('small');
        caption.textContent = point.photoCaption || '';
        community.after(photo, caption);
        photo.addEventListener('load', () => {
          if (marker.isPopupOpen()) marker.getPopup().update();
        }, { once: true });
        marker.getPopup().update();
      });
    }
    markers.set(point.key, marker);
  }
  if (markers.size) {
    const bounds = leaflet.latLngBounds([...markers.values()].map(marker => marker.getLatLng()));
    map.fitBounds(bounds, { padding: [30, 30], maxZoom: 9 });
  }

  for (const button of document.querySelectorAll('[data-map-show]')) {
    const marker = markers.get(button.dataset.mapShow);
    if (!marker) continue;
    button.hidden = false;
    button.addEventListener('click', () => {
      map.closePopup();
      container.scrollIntoView({ block: 'nearest' });
      container.focus({ preventScroll: true });
      map.setView(marker.getLatLng(), Math.max(map.getZoom(), 9));
    });
  }
})();