// Preview the chosen library photo without saving or changing the public profile.
const photoPicker = document.querySelector('[data-profile-photo]');
const photoPreview = document.querySelector('[data-profile-photo-preview]');

if (photoPicker && photoPreview) {
    photoPicker.addEventListener('change', () => {
        const selected = photoPicker.selectedOptions[0];
        if (!selected.value) {
            photoPreview.removeAttribute('src');
            photoPreview.alt = '';
            photoPreview.hidden = true;
            return;
        }
        photoPreview.src = '/images/' + encodeURIComponent(selected.value) + '.webp';
        photoPreview.alt = selected.dataset.alt;
        photoPreview.hidden = false;
    });
}
