const path = require('node:path');
const { photos } = require('./presentation-catalog');
const { projectRoot } = require('./const');

// Keep public availability separate from the private names and permission dates.
async function availableProfilePhotos(database) {
    if (!database) return {};
    try {
        const rows = await database('profile_photo_reviews').whereNotNull('cleared_at')
            .whereNull('withdrawn_at').pluck('photo_key');
        return Object.fromEntries(rows.filter(key => Object.hasOwn(photos, key)).map(key => [key, photos[key]]));
    } catch (error) {
        if (error.code === '42P01') return {};
        throw error;
    }
}

// Intercept the existing image URLs before static serving, including encoded paths.
function protectProfilePhotos(database) {
    return async (req, res, next) => {
        let pathname;
        try {
            pathname = path.posix.normalize(decodeURIComponent(req.path).replaceAll('\\', '/')).toLowerCase();
        } catch {
            return next();
        }
        const key = pathname.match(/^\/images\/([a-z0-9-]+)\.webp$/)?.[1];
        if (!key || !Object.hasOwn(photos, key)) return next();
        res.set('Cache-Control', 'no-store');
        if (!Object.hasOwn(await availableProfilePhotos(database), key)) return res.sendStatus(404);
        res.sendFile(path.join(projectRoot, 'public', 'images', key + '.webp'), { cacheControl: false });
    };
}

module.exports = { availableProfilePhotos, protectProfilePhotos };
