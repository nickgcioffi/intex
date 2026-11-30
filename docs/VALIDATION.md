# Validation evidence

Validated 2026-11-18. Implementation began from main commit `95c911b`.

## End-to-end deployment

[Deploy main run 44403190311, attempt 10](https://github.com/nickgcioffi/intex/actions/runs/44403190311/attempts/10)
completed successfully. It revalidated the main commit, exchanged GitHub OIDC for
short-lived AWS credentials, uploaded the release, registered a Beanstalk application
version, updated the environment, waited for Ready/Green and verified the exact
release over HTTP.

Verified release:
`git-97dd7ecf543e16ac127b41481e884a450219ddd5-44403190311-10`.

Live health: <http://intex-dev.eba-yv2pttdh.us-east-2.elasticbeanstalk.com/health>.
Enhanced health reported one healthy instance and application update complete.

PR #2 was merged with explicit owner approval. PR #7 records the downstream
permissions discovered during live validation, the environment-ID binding, the
fail-fast deployment error check, and the updated operations runbook. Consult its
linked Actions checks for the latest source revision and subsequent deployment run.

## Application and infrastructure checks

- Nine application/deployment tests pass: health/version, routes, opt-in PostgreSQL,
  verified TLS configuration, busy-environment rejection, synchronous AWS denial,
  exact HTTP verification after a mocked AWS update, invalid artifact configuration,
  and prompt failure on asynchronous Beanstalk errors. Control-plane unit tests use
  mocks; the end-to-end run above used real AWS.
- Five CDK assertions pass, covering single-instance/no-RDS/no-NAT/no-ALB sizing,
  exact immutable OIDC subject, private artifacts/monitoring, the AWS enhanced-health
  policy path and internal stack tag restrictions.
- TypeScript checking, CDK synthesis, cfn-lint 1.60.1, AWS validate-template,
  shell syntax and source-bundle integrity passed.
- The extracted deployment ZIP ran using production dependencies only and returned
  its packaged release. No credentials, IaC, `.git` or `node_modules` were bundled.
- GitHub pull-request validation ran successfully on Ubuntu. The manually dispatched
  [health-monitor workflow](https://github.com/nickgcioffi/intex/actions/runs/44404374201)
  also passed against the live environment.
- The application dependency audit has no findings. CDK tooling has a documented
  moderate bundled minimatch advisory; there are no high/critical audit findings.

## AWS access, resources and IAM

- AWS access was verified independently of GitHub after owner-approved sign-in:
  account `600138214348`, IAM user `nickgboff`, local profile `intex`.
- The supported Node.js 26 AL2023 v6.12.3 platform was confirmed through AWS.
- `IntexPipeline` creation and subsequent IAM-only updates completed successfully.
  The enhanced-health policy path is `service-role/AWSElasticBeanstalkEnhancedHealth`.
- Actual topology: one t3.micro, 10 GiB gp3, one public IPv4 address, IMDSv2 required,
  no load balancer, no NAT gateway and no database. Auto Scaling min/max/desired are
  all 1; no processes remained suspended after deployment.
- Application logs arrived in CloudWatch with seven-day retention. The
  EnvironmentHealth metric, health alarm and $20 Ohio budget were verified.
- The actual GitHub subject prefix was obtained from the repository API:
  `repo:nickgcioffi@206786338/intex@1460597852`. Trust requires the full main-branch
  subject and audience `sts.amazonaws.com`. The real workflow's OIDC exchange passed.
- CloudTrail from the successful operator smoke deployment established the required
  downstream API calls. Stack update and Auto Scaling process permissions were
  explicitly approved by the owner after automatic approval review requested
  additional authorization. They are bound to environment `e-8fetrwpb5e`, Project
  `intex`, environment name `intex-dev`, and region `us-east-2`.
- IAM Access Analyzer validated the deployed identity policy with zero findings.
- Final IAM simulations denied reading/writing/deleting CougarCalc object bodies,
  updating an unrelated stack, creating a stack, passing IAM roles, launching EC2
  and terminating the INTEX environment. No static AWS access keys were added to GitHub.

## Shared regional service bucket

`elasticbeanstalk-us-east-2-600138214348` predates INTEX and contains CougarCalc data.
Beanstalk environment creation automatically added the INTEX instance role to its
existing bucket policy. That dependency was disclosed; the owner explicitly approved
subsequent scoped maintenance while requiring CougarCalc preservation.

After the successful GitHub deployment, comparison with the saved pre-maintenance
baseline found all 18 protected/non-INTEX objects unchanged by key, ETag and size.
The bucket policy, ownership controls and public-access settings were also unchanged
from that baseline. INTEX runtime copies/manifests changed as expected. The deployment
role can read shared ACL metadata, but cannot read/write/delete CougarCalc object
bodies. Preserve this bucket during project teardown.

## Remaining manual steps and limits

- Confirm the latest SNS subscription email; the subscription was still pending
  confirmation at final inspection. Alarm email delivery is not claimed as tested.
- Review/merge the scoped fix in PR #7 and require PR approvals/status checks on main
  according to team policy. No unreviewed changes were pushed directly to main.
- No RDS connection, destructive teardown or database rollback test was performed.
- The placeholder uses HTTP and all-at-once deployment downtime. Add TLS before
  using real credentials or sensitive data.
- Planning allowance: $13–17/month before credits, taxes and variable usage. The
  $20 regional budget is an alert, not a spending cap, and includes other Ohio costs.

## Dormant-mode preparation

A separate change adds `EnvironmentEnabled` with a compatibility default of `true`.
Only the live Beanstalk environment and health alarm depend on its active condition;
references in environment-specific outputs carry the same condition. Foundation
resources remain unconditional. Six CDK assertions, type checks, synthesis and
cfn-lint pass for this change. The dormant change set must be reviewed and explicitly
approved before execution; source ZIPs and application-version history are retained.
The November 30 activation checklist is in `docs/DORMANCY.md`.

## November 30: Sydney migration

The group selected `ap-southeast-2`. The reviewed migration changes the default CDK
region, region-derived IAM/budget restrictions, Node.js 26 platform patch to v6.12.4,
workflow AWS_REGION variable and deployment-script region handling. Ten application/
deployment tests and seven infrastructure assertions cover the new target and region
isolation. Sydney deployment evidence is recorded in the migration PR after live
verification; prior Ohio evidence above remains historical.

### Sydney activation follow-up

On November 30, PR #11 was merged and the Sydney stack reached CREATE_COMPLETE.
The environment is `e-jrkfe2bzbu`; its deployment role is bound to that exact ID.
The first Sydney GitHub run, [46530963653](https://github.com/nickgcioffi/intex/actions/runs/46530963653),
passed application/infra validation and successfully assumed the Sydney role through
OIDC, then stopped on Beanstalk's `logs:CreateLogGroup` check for
`/aws/elasticbeanstalk/intex-dev/var/log/web.stdout.log`. The follow-up policy grants
only that action on that exact account/region/group; it adds no log deletion,
log-reading or unrelated workload permissions. Live verification must be rerun
after this policy is applied.

Ohio's environment was returned to dormancy with explicit owner approval. All 14
saved application versions and 18 protected shared-bucket objects remain unchanged;
the shared bucket policy retains the same grants (principal ordering changed).
Sydney has one t3.micro, IMDSv2 required, no load balancer, seven-day CloudWatch
log retention, a health alarm and a $20 Sydney regional budget. The separate Sydney
SNS email subscription still requires confirmation.

The retry after PR #12 ([46531677148](https://github.com/nickgcioffi/intex/actions/runs/46531677148))
passed the stdout-group check, then failed the same action on `nginx/error.log`.
The next policy enumerates the seven existing platform log groups under this
exact environment: stdout, nginx access/error, eb-engine, eb-hooks, and httpd
access/error. It grants only creation, with no wildcard log-group names, log
reading, deletion or changes to other applications. End-to-end success remains
pending the updated policy and a fresh run.

The next GitHub run ([46532372452](https://github.com/nickgcioffi/intex/actions/runs/46532372452))
passed creation checks and failed `logs:PutRetentionPolicy`. An operator diagnostic
deployment of the exact same saved release served the expected `/health` version
from Sydney. CloudTrail records at `2026-11-30T23:00:30Z` confirm
`PutRetentionPolicy` with `retentionInDays: 7` on all seven named INTEX groups.
The retention follow-up adds only this action on those same exact ARNs; a fresh
GitHub OIDC deployment remains required to establish end-to-end success.
