if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/field/sw.js', {
        scope: '/field/'
    })
    .then(registration => {
        console.log('Service worker registered:', registration.scope);
    })
    .catch(error => {
        console.error('Registration failed:', error);
    });
}