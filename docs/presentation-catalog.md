# Presentation catalog

The walkthrough starts at `/presentation`. Use `/impact-map?view=profiles` for the nine locations and `/businesses?view=profiles` for the three business profiles. Pillar links from the catalog select the same records. The normal pillar pages include these profiles. The map and business directory show these profiles alongside eligible field-backed records, avoiding duplicate names. Records with old placeholder labels are excluded from public listings. Explicit profile views and the catalog detail pages use a no-index response. These records stay separate from live field reporting. Sample dates, locations and figures belong to the presentation scenario. Town-level map coordinates are based on [GeoNames](https://www.geonames.org/SB/largest-cities-in-solomon-islands.html); they do not identify actual project sites.

Apply `sql/intex_presentation_catalog_seed.sql` to a presentation database to create the initial profiles in the existing versioned `public_content` table. The SQL is optional for the ordinary release and can run again without replacing published edits. It is not applied by the deployment workflow.

In the staff dashboard or content editor, open **Project and business profiles**. A staff member can edit a draft, including the date, result, description, location and featured photo. Select one of the supplied SR&C images. An editor or administrator can publish the saved draft. The project and business pages, pillar cards, and profile map then use that published version. The editor retains the version history and records the publication in the audit log.

Education reports students supported and students who received school supplies as separate results. Basic Human Needs reports completed WASH stations and repaired homes. Job Creation keeps paid crew participation and the latest dated business headcounts separate. The catalog does not sum overlapping measures or add these results to the live site.


## Profile photo consent

Apply `sql/intex_profile_photo_consent.sql` before deploying the profile photo gate. The migration logs the site team's confirmation for the nine existing library photos. The original names and permission dates stay unknown. Rerunning the migration preserves withdrawals.

From **Content editor → Project and business profiles → Manage profile photo consent**, editors and admins can record each person's name and the date permission was granted. Select **Child** to require the guardian’s name. Verify that everyone pictured has a permission record before clearing a photo. Withdrawing a photo blocks its public image URL and removes it from profile pages and directory cards. Choose a replacement photo or save a profile without a photo. The version history is retained.
