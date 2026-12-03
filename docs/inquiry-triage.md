# Inquiry triage and email

The staff inquiry inbox uses the existing INTEX login, MFA, `admin` and `staff` access, and Resend sender. Intake saves the original submission, CRM record, and queue entries in PostgreSQL. The Elastic Beanstalk web process then runs short background jobs using PostgreSQL leases. It can restart or run on multiple instances without simultaneously claiming the same work. See the [Fall 2026 INTEX brief](https://intex.schuetzler.net/projects/intex-f26).

## Routing and privacy

- **Type** uses the six existing inquiry topics. **Pillar** uses Education, Basic human needs, Job creation, or Unclear. **Opportunity value** uses Low, Medium, High, or Unclear. **Spam** is advisory. **Responsible team** uses fundraising, university partnerships, business partnerships, volunteer coordination, or the general inbox. Staff select an actual owner independently from eligible active accounts.
- OpenAI receives two inquiry-specific fields. The first is an exact match to a vetted public organization name, or null. The second is a short set of fixed topic phrases derived locally from the reason for contact. The original message, names, contact details, addresses, identifiers, beneficiary information, and attachments stay outside the OpenAI request. Details with no matching phrase remain available to staff in the CRM.
- The Responses API uses strict Structured Outputs, `store: false`, and an empty tool list. The application validates the returned fields before saving them. OpenAI documents standard abuse-monitoring retention of up to 30 days, subject to project data controls. [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data)
- Staff accept, edit, or reject each suggestion. Original suggestions stay separate from append-only review records, which identify the reviewer and time. The inbox measures override frequency using the latest AI-backed review for each inquiry. It divides edited or rejected fields by all reviewed fields, including drafts. Fictional testing produced four overrides in six decisions. Production override results require actual staff reviews.
- The fallback uses the same staff screen for manual classifications and replies. Staff can retry failed assessments. Each run makes at most three attempts with a 12-second provider timeout and delayed retries for transient failures. An ambiguous remote timeout or restart can cause another API call. PostgreSQL stores one completed assessment per inquiry. Preexisting inquiries can be queued individually by staff.

## Email and follow-up

- A predefined acknowledgment goes to the submitter. Assignment and first overdue reminders go to the active owner and include a staff-only link. A reply requires a saved staff review and separate confirmation of the exact text and recipient. Suspected spam cannot close or discard an inquiry automatically.
- The unanswered flag starts on the fifth following weekday in Honiara. It uses Monday through Friday and excludes the submission day. Public holidays are currently counted as weekdays. A response recorded outside INTEX, provider acceptance of a staff reply, or a CRM status indicating earlier contact clears the flag. Closed inquiries are excluded.
- The email outbox keeps request state, a stable Resend idempotency key, provider receipt, and the latest observed event. Delivery checks start five minutes after acceptance and stop at a terminal event or after seven days. The existing key needs permission for the retrieve-email endpoint to refresh delivery status. A sending-only key may leave records at Accepted. An uncertain send is held after the retry limit or before the provider key window expires. Staff can verify it in Resend without resending the same draft. [Resend idempotency](https://resend.com/docs/dashboard/emails/idempotency-keys), [retrieve email](https://resend.com/docs/api-reference/emails/retrieve-email), [API key permissions](https://resend.com/changelog/new-api-key-permissions)

## Evaluation and cost

The original 30 fictional messages and full-message labels are in `test/fixtures/inquiry-evaluation.json`. The cue-only reference in `test/fixtures/inquiry-evaluation-sanitized.json` records the exact sanitized payload, all five expected labels, and a value rationale for each case. The author of the cue changes assigned the cue-only labels from those payloads before scoring model outputs. The reference represents one annotator's judgment.

Run `node scripts/evaluate-inquiry-triage.js --check-fixture` to confirm coverage, payload snapshots, and consistent labels on duplicate payloads without an API call. Omit the flag to run the paid evaluation. It reports agreement with the original full-message labels and with the cue-only reference, using the same model response for both. The earlier runs below used earlier cue extraction and were scored against the full-message labels.

All four runs used the same 30 fictional inquiries and expected labels. Both original Luna runs and the Terra run used the original prompt and a 1,000-token output cap. The revised run used the updated opportunity-value rubric, low reasoning, and a 1,500-token output cap. To repeat the revised run, use the revised prompt and 1,500-token cap with `OPENAI_MODEL=gpt-6-luna OPENAI_REASONING_EFFORT=low node scripts/evaluate-inquiry-triage.js`.

| Metric | Original prompt, low | Original prompt, high | Revised prompt, low | Terra medium, original prompt |
| --- | ---: | ---: | ---: | ---: |
| Inquiry type | 29/30 (96.7%) | 28/30 (93.3%) | 29/30 (96.7%) | 28/30 (93.3%) |
| Pillar | 29/30 (96.7%) | 29/30 (96.7%) | 29/30 (96.7%) | 29/30 (96.7%) |
| Opportunity value | 16/30 (53.3%) | 16/30 (53.3%) | 8/30 (26.7%) | 12/30 (40.0%) |
| Suspected spam | 30/30 (100%) | 30/30 (100%) | 30/30 (100%) | 30/30 (100%) |
| Responsible team | 29/30 (96.7%) | 28/30 (93.3%) | 29/30 (96.7%) | 28/30 (93.3%) |
| All five labels correct | 14/30 (46.7%) | 13/30 (43.3%) | 7/30 (23.3%) | 9/30 (30.0%) |
| Valid structured outputs | 30/30 | 30/30 | 30/30 | 30/30 |
| Input tokens | 7,303 | 7,303 | 9,733 | 7,303 |
| Output tokens | 3,843 | 6,277 | 4,636 | 4,835 |
| Mean latency | 1,489 ms | 1,984 ms | 1,490 ms | 3,507 ms |
| Median latency | 1,427 ms | 1,906 ms | 1,501 ms | 3,366 ms |
| Estimated cost for 30 inquiries | $0.00265 | $0.00387 | $0.00329 | $0.03148 |
| Estimated cost per 1,000 inquiries before retries | $0.09 | $0.13 | $0.11 | $1.05 |

With the original prompt, high reasoning corrected three opportunity-value labels that low missed and missed three that low got right. Its mean latency was 33% higher, and its estimated cost was 46% higher.

On low reasoning, the revised prompt matched eight opportunity-value labels, down from 16 with the original prompt. It marked nine of ten expected Medium cases as Unclear and all six expected High cases as Medium or Unclear. All four other classifications matched the original low run case for case. Mean latency was nearly identical and estimated cost increased by 24%. The largest revised response used 227 output tokens. The rubric and token cap changed together, so the comparison does not isolate their effects. Each configuration was evaluated once.

GPT-6.1 Terra at medium reasoning matched 12 opportunity-value labels versus 16 for Luna at low reasoning with the same original prompt and cap. All 30 Terra responses passed structured validation. The largest used 285 output tokens. Terra took 2.36 times as long on average and cost about 11.9 times as much using uncached standard rates of $1 per million input tokens and $5 per million output tokens. The estimate uses reported token counts. The evaluation script currently calculates cost only for Luna. To repeat the Terra run with the original prompt, use `OPENAI_MODEL=gpt-6.1-terra OPENAI_REASONING_EFFORT=medium node scripts/evaluate-inquiry-triage.js`. [GPT-6.1 Terra model and pricing](https://developers.openai.com/api/docs/models/gpt-6.1-terra)

Attempts record request model, returned model when available, reasoning effort, tokens, estimated cost, and latency. Other configured models record usage with a blank cost estimate until pricing is added. Draft writing quality, production accuracy, and actual staff override rates need live review. [GPT-6 Luna model and pricing](https://developers.openai.com/api/docs/models/gpt-6-luna)

### Opportunity-value error analysis

Replayed the 30 fictional messages through the local sanitizer and compared the resulting payloads with the fixture labels and all four saved runs. The fixture has no organization field, so every payload had a null organization and only fixed topic cues. The labels reflect the full fictional messages.

| Finding | Fixture evidence |
| --- | --- |
| One input has conflicting labels | V04, O01, and O02 all become `General information request`. Asking about volunteering is labeled Unclear, while requesting an annual report or contact hours is labeled Low. A fixed prediction for this input can match at most two of the three labels. There are 27 distinct payloads and an exact-match ceiling of 29/30 for a deterministic lookup, even with the fixture memorized. |
| Scale and duration are conflated | D01's small donation loses the word “small”. D03, F04, B03, and V03 share the cue `Small or one-time contribution`. One-time status leaves the size open. F04 has credible evidence of a small grant in its original wording, while B03 gives no size for its one-time gift of classroom materials. |
| High-value cues lack commitment and impact | All six expected High cases receive `Potential sustained or substantial support`. The cue merges duration and scale and loses whether support is being offered, proposed, or explored. F01's foundation offers a multi-year grant, F05's foundation is exploring one, and V05 offers multi-year mentoring without a stated level of effort. High is plausible in several of these cases. The sanitized cue alone leaves room for Medium. |
| Some Medium errors remain informative | F02 and F03 combine grant or institutional-funding cues with a specific pillar. B01 combines business, in-kind support, and basic needs. Medium is a reasonable provisional label. Original Luna at low reasoning matched all three. Revised Luna at low matched B01 and returned Unclear for F02 and F03. Other Medium cases lose decisive action verbs, such as U02's offer to perform a water-access survey. |
| Spam and value are different judgments | S01–S03 are labeled Low and every run returned Unclear for value. The payloads provide evidence for suspected spam and little evidence of a legitimate opportunity to value. The fixture needs an explicit rule for this case if Low is the intended answer. |

The earlier scores measure agreement with the original full-message labels under reduced input. They combine information loss, differences in how the rubric treats borderline cases, and model error. The audit above used saved results and made no API calls.

### Expanded privacy-preserving cues and rubric

The sanitizer emits fixed phrases for duration, scale, an actionable offer, stated intent, exploratory interest, contribution logistics, routine administrative requests, and potential spam signals. The phrases separate a one-time timeframe from small scale and a recurring timeframe from a commitment. A name, amount, contact detail, or verbatim message fragment cannot be interpolated into these cues. Exact matches to vetted public organization names still use the existing optional allowlist.

| Classification | Decision rule |
| --- | --- |
| High | Credible, actionable offer or stated intent with evidence of substantial scale or sustained benefit. A significant one-time gift can qualify. Duration or exploration alone is insufficient. |
| Medium | Specific, relevant opportunity with a practical follow-up, even when scope or commitment is uncertain. A concrete proposed activity can qualify. |
| Low | Evidence of an actually small, bounded contribution or a routine administrative request, such as asking for contact hours or an annual report. A one-time timeframe does not establish size. |
| Unclear | General interest, a question about contributing, insufficient or conflicting evidence, or suspected spam without a credible legitimate offer. |
| Suspected spam | Independent advisory flag for evidence of deceptive demands, unsolicited promotion, or instruction overrides. A link-click phrase, routine question, or low opportunity value alone is insufficient. Staff retain approval and control of each inquiry. |

The expanded fixture has 29 distinct payloads. The two identical routine-request payloads both have Low value and the same labels across all five fields. The former collision between routine requests and general volunteer interest is resolved. The original full-message labels remain intact for historical comparisons.

#### Expanded-cue benchmark
GPT-6 Luna at low reasoning used the expanded cues and rubric with the checked-out 1,000-token output cap. All 30 calls returned valid structured output.

| Metric | Full-message reference | Cue-only reference |
| --- | ---: | ---: |
| Inquiry type | 30/30 | 30/30 |
| Pillar | 30/30 | 30/30 |
| Opportunity value | 11/30 (36.7%) | 19/30 (63.3%) |
| Suspected spam | 30/30 | 30/30 |
| Responsible team | 28/30 | 28/30 |
| All five labels correct | 9/30 | 17/30 |

The references differ on value for 10 of 30 cases. The model matched the cue-only reference on eight of those ten. On cases where both references agree, it matched 11 of 20. Nine of the 11 cue-only value misses were predictions of Unclear, including the grant opportunities F01–F04 and the specific in-kind offer B01. The remaining misses were B02 and V03, both rated Medium by the model. Full-message value agreement fell from 16 in the original Luna low run to 11 in the expanded run. Cue-only labels are available for the expanded run alone.

The run used 13,854 input tokens and 4,788 output tokens. Mean latency was 1,632 ms, median latency was 1,602 ms, and the estimated cost was $0.00378 using the same uncached standard rates as the prior Luna runs.

## Deployment

1. Confirm the existing RDS inquiry tables and columns, especially `inquiries.inquiry_id`, `inquiry_pillars`, `inquiry_support_types`, and `crm.last_contacted`. Review and apply `sql/intex_inquiry_triage.sql` separately to the intended database. It adds the triage queue, review history, email outbox, and indexes. The application role needs read/write access to these tables and use of the review identity sequence. The existing release bundle excludes SQL and does not run migrations.
2. Configure `OPENAI_API_KEY` through the environment's existing secret mechanism. Set `OPENAI_MODEL` and `OPENAI_REASONING_EFFORT` only to override `gpt-6-luna` and `low`. The combination was verified against the live Responses API with a fictional request. Leave `OPENAI_PUBLIC_ORGANIZATIONS` empty or list only vetted public organization names separated by `|`. Keep the existing `RESEND_API_KEY` configured and set `APP_URL` to the site's HTTPS origin for staff email links.
3. Deploy through the existing GitHub and Elastic Beanstalk pipeline. In staging, submit a fictional inquiry using a team-controlled mailbox, wait for the assessment, make a staff review, approve a reply, and verify acknowledgment and delivery status. Use a team-controlled staff mailbox to check assignment and overdue reminders.
4. If the AI service needs to be disabled, remove `OPENAI_API_KEY` and restart the app. Staff can continue manual review and approved correspondence. Existing queue and review records remain available after re-enabling AI. The migration was tested locally only. The shared RDS database was unavailable for inspection from this workspace, and neither the migration nor the Elastic Beanstalk deployment was run.

Other INTEX deliverables such as donor updates from field data, CRM contact deduplication, and CSV export are outside this feature.
