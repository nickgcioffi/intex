const resetForm = document.querySelector('#reset-password-form');
const tokenField = resetForm.elements.namedItem('token');
if (!tokenField.value && location.hash) {
    tokenField.value = new URLSearchParams(location.hash.slice(1)).get('token') || '';
    history.replaceState(null, '', location.pathname);
}
resetForm.hidden = !tokenField.value;
document.querySelector('#reset-link-missing').hidden = !!tokenField.value;
