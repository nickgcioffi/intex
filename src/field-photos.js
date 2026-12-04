// Share the photo consent rules between staff review and public pages.
const { localDate } = require('../lib/inquiry-workflow');
const { publicFieldEntries } = require('./database');

// Find rosters with at least one subject and no missing, withdrawn, or future authorization dates.
function completePhotoRosters(db) {
    const subjects = db('field_photo_subjects as subject').whereColumn('subject.media_id', 'review.media_id');
    const guardianRequired = db('media as upload').whereColumn('upload.media_id', 'review.media_id')
        .where('upload.field_consent_at_upload', 'guardian');
    return db('field_photo_reviews as review').whereExists(subjects.clone())
        .where(builder => builder.whereNotExists(guardianRequired)
            .orWhereExists(subjects.clone().where('subject.authorization_type', 'guardian')))
        .whereNotExists(subjects.clone().where(builder => builder.whereNotNull('subject.withdrawn_date')
            .orWhereNull('subject.consent_date').orWhere('subject.consent_date', '>', db.raw(localDate))
            .orWhere('subject.guardian_authorized_date', '>', db.raw(localDate))));
}

// Photos supplied by SR&C for public use, tied to specific existing records.
const curatedDetailPhotos = new Map([
    ['project-1', {
        name: '[Demo] Community learning support',
        photoUrl: '/images/srca-detail-community-learning.webp',
        photoCaption: 'Children and adults gather outdoors in the Solomon Islands.'
    }],
    ['project-2', {
        name: '[Demo] Water access partnership',
        photoUrl: '/images/srca-detail-project-water.webp',
        photoCaption: 'Community members gather at a water tank installation in the Solomon Islands.'
    }],
    ['project-3', {
        name: '[Demo] Enterprise pathway',
        photoUrl: '/images/srca-detail-enterprise-garden.webp',
        photoCaption: 'A garden in the Solomon Islands.'
    }],
    ['business-1', {
        name: 'Demo Sewing Workshop',
        photoUrl: '/images/srca-business-training.webp',
        photoCaption: 'Participants gather for an SR&C small-business class.'
    }]
]);

// Use a curated photo only for its matching demo record when it lacks a published photo.
function addCuratedDetailPhoto(record, key) {
    const photo = curatedDetailPhotos.get(key);
    if (photo && record?.name === photo.name && !record.photoUrl) {
        record.photoUrl = photo.photoUrl;
        record.photoCaption = photo.photoCaption;
    }
}

// Require the photo to be linked to the approved, consented field entry named in its publication record.
function publicFieldPhotos(database) {
    return publicFieldEntries(database)
        .join('field_entry_photos as photo', 'photo.field_entry_id', 'entry.field_entry_id')
        .join('media as media', 'media.media_id', 'photo.media_id')
        .join(completePhotoRosters(database).as('publication'), builder => builder
            .on('publication.media_id', '=', 'photo.media_id')
            .on('publication.published_entry_id', '=', 'entry.field_entry_id'))
        .whereNotNull('publication.public_id')
        .where('media.file_type', 'image/jpeg').whereNotNull('media.photo_bytes')
        .whereIn('media.consent_status', ['pending', 'approved']);
}


module.exports = { completePhotoRosters, addCuratedDetailPhoto, publicFieldPhotos };
