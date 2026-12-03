# Field photo consent

Apply [the consent migration](../sql/intex_field_photo_consent.sql) once after the field synchronization migration, with database-owner approval and before deploying the consent feature. It adds a review, individual subject records and an audit history for each managed photo. It leaves original entries, uploads and legacy consent records intact and creates zero permissions to publish. Confirm `field_entry_photos(field_entry_id, media_id)` has a composite primary key or unique constraint as in the repository's database fixture. If the migration owner and application role differ, the app role needs SELECT, INSERT and UPDATE on `field_photo_reviews` and `field_photo_subjects`, SELECT and INSERT on `field_photo_events`, and USAGE on the two identity sequences. Have the database owner review the existing consent tables before any evidence-based import.

## Reviewing a photo

1. Sign in with MFA and an active staff profile. Administrators can open **Photo consent** from **Field review**. Editors can open it from **Content editor**.
2. Open a photo and review the private preview. Add every identifiable person separately. Use a private reference that identifies the person in the signed permission records. The page does not require a full name, date of birth or contact information.
3. Record each person's public photo consent date from the signed permission record. If a guardian is required, also record the guardian's private reference and authorization date. Dates are checked in the Solomon Islands time zone. Keep the original evidence in the organization's restricted records.
4. Verify that the roster accounts for every identifiable person and all grants are complete. Use **Publish photo** as a separate action after field entry approval. The field entry's recorded consent is also required. A photo attached to an eligible location appears on the Impact Map when that entry is the current map entry. The map shows one published photo per entry. Use **Unpublish photo** to take a photo offline while staff review a dispute or correct its roster. Another deliberate publication gets a new URL.
5. When someone withdraws, record the date under their photo subject record. Repeat this for each affected photo. One withdrawal removes the whole photo and blocks further publishing of that upload. Adding a subject also takes a published photo offline and clears roster verification. Finishing its roster takes a fresh verification and deliberate publish action.

The public image route checks the entry and every subject on each request. The map and image responses use `Cache-Control: no-store`. Once withdrawal commits, new map responses omit the photo and direct requests to its previous URL return 404. A response that already started and copies already downloaded by visitors cannot be recalled. The upload, consent and withdrawal dates, and the actor and timestamp for each action remain in staff-only records.

## Legacy media and rollback

JPEG uploads backed by `media.photo_bytes` qualify for review when the original media consent status is `pending` or `approved`. The new individual permissions and publication decisions govern public access. The old map photo survives in [the repository archive](../assets/legacy/demo-business-training.webp) outside the static tree and deployment bundle. Access through its old URL ends when the application with the new static tree is serving requests. Any already cached historical responses must expire or be purged through their respective caches.

Review Git rollback in a separate worktree. Revert the photo-specific application and navigation commits in reverse order while keeping `Retire the static Impact Map photo path`. Deploying the original artifact would restore the legacy public static route. The earlier business-directory and content-permission commits can be reviewed or reverted independently.

After the rolled-back application is serving requests, take an access-restricted backup of the consent and audit records before applying [the schema rollback](../sql/intex_field_photo_consent_rollback.sql). The rollback drops those records. Keeping the tables lets staff preserve the workflow history while the public photo feature is offline.

After a release or rollback, check a previously published photo URL and the legacy URL directly in a fresh browser session. Confirm both are unavailable after rollback, the Impact Map still loads eligible locations, and field review still serves the original uploads to authorized staff.
