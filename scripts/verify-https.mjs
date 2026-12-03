// Redirects are tested without following them; /health checks TLS and release separately.
const endpoint = new URL(process.argv[2]);
if (endpoint.protocol !== 'https:') throw new Error('APP_URL must use HTTPS');
const secure = new URL('/health?redirect-check=1', endpoint);
const plain = new URL(secure);
plain.protocol = 'http:';
// Read the redirect response itself so we can check where it sends visitors.
const response = await fetch(plain, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
const location = response.headers.get('location');
// ALB includes :443 explicitly; URL canonicalization removes the default port.
if (response.status !== 301 || !location || new URL(location, plain).href !== secure.href) {
  throw new Error(`Expected HTTP 301 to ${secure.href}; got ${response.status} ${response.headers.get('location')}`);
}
console.log('Verified HTTP-to-HTTPS redirect preserves hostname, path and query');
