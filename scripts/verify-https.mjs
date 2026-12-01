// Redirects are tested without following them; /health checks TLS and release separately.
const endpoint = new URL(process.argv[2]);
if (endpoint.protocol !== 'https:') throw new Error('APP_URL must use HTTPS');
const secure = new URL('/health?redirect-check=1', endpoint);
const plain = new URL(secure);
plain.protocol = 'http:';
const response = await fetch(plain, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
if (response.status !== 301 || response.headers.get('location') !== secure.href) {
  throw new Error(`Expected HTTP 301 to ${secure.href}; got ${response.status} ${response.headers.get('location')}`);
}
console.log('Verified HTTP-to-HTTPS redirect preserves hostname, path and query');
