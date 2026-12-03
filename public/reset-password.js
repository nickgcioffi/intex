// Move the reset token from the URL fragment into the hidden form field.
const resetForm = document.querySelector('#reset-password-form');
const tokenField = resetForm.elements.namedItem('token');
if (!tokenField.value && location.hash) {
    tokenField.value = new URLSearchParams(location.hash.slice(1)).get('token') || '';
    // Remove the fragment from the address bar once the form has the token.
    history.replaceState(null, '', location.pathname);
}
// Show the form only when it has a token to submit.
resetForm.hidden = !tokenField.value;
document.querySelector('#reset-link-missing').hidden = !!tokenField.value;
