# Presentation catalog

The walkthrough starts at `/presentation`. Use `/impact-map?view=profiles` for the eight locations and `/businesses?view=profiles` for the two business profiles. Pillar links from the catalog select the same records. The presentation is opt-in, uses a no-index response for its pages, and does not add any records to live field reporting. Sample dates, locations and figures belong to the presentation scenario. Town-level map coordinates are based on [GeoNames](https://www.geonames.org/SB/largest-cities-in-solomon-islands.html); they do not identify actual project sites.

Apply `sql/intex_presentation_catalog_seed.sql` to a presentation database to create the initial profiles in the existing versioned `public_content` table. The SQL is optional for the ordinary release and can run again without replacing published edits. It is not applied by the deployment workflow.

In the staff dashboard or content editor, open **Presentation projects and businesses**. A staff member can edit a draft, including the date, result, description, location and featured photo. Select one of the supplied SR&C images. An editor or administrator can publish the saved draft. The project and business pages, pillar cards, and demo map then use that published version. The editor retains the version history and records the publication in the audit log.

Education reports students supported and students who received school supplies as separate results. Basic Human Needs reports completed WASH stations and repaired homes. Job Creation keeps paid crew participation and the latest dated business headcounts separate. The catalog does not sum overlapping measures or add these results to the live site.
