# Sydney ALB conversion

Reviewed and approved November 30, 2026. The same-name environment recreation has
been executed; the new environment is Ready/Green and public HTTPS is verified.
The original planning details below record why recreation was required.
Branch: `codex/intex-alb-https`.

## Original live-state finding and deployment blocker

Account `600138214348`, region `ap-southeast-2`, stack `IntexPipeline`.
`intex-dev` (`e-jrkfe2bzbu`) is Ready/Green and SingleInstance. There is no ALB.
The live VPC and application security group belong to this CDK stack already.

Read-only `ValidateConfigurationSettings` rejects the proposed in-place change:
`LoadBalancer type option cannot be changed.` Removing `LoadBalancerType=application`
reproduces the console error under `aws:elb:loadbalancer/SecurityGroups` (Classic),
not `aws:elbv2:loadbalancer` (ALB). Adding a Classic SG would select the wrong architecture.
Do not run a direct CDK deployment of the final template against the current environment.

AWS also warns that converting to load balanced replaces the existing instances.
The static parent-stack diff cannot reveal every Beanstalk internal resource replacement.

## Desired configuration

- Preserve `Vpc8378EB38`: `vpc-04d4c697ad39c9634`, CIDR `10.42.0.0/16`.
- Both EC2 `Subnets` and ALB `ELBSubnets`: `subnet-02018033f46b34a2c`
  (`10.42.0.0/24`, Sydney AZ a), `subnet-0955a283c8309a7d8`
  (`10.42.1.0/24`, Sydney AZ b). Keep public IPs and no NAT gateways.
- Dedicated Beanstalk-owned Application Load Balancer, public scheme.
- Minimum 1, maximum 2 `t3.micro`; retain 10 GiB gp3 per instance.
- EC2 retains `ApplicationSecurityGroup3903A0DC`: `sg-057472ddd90a91b91`.
  `DisableDefaultEC2SecurityGroup=true` remains explicit.
- ALB `SecurityGroups` and `ManagedSecurityGroup` explicitly reference
  `sg-08a0fc48325fe0ba2` (`intex-alb-sg`). Never assign this group to EC2.
- HTTPS 443 uses the existing issued ACM certificate:
  `arn:aws:acm:ap-southeast-2:600138214348:certificate/4c65dd81-79ac-4286-ab4e-26e687e8d64a`.
  It covers `solomonrc.org` and `*.solomonrc.org`.
- ALB target process is HTTP 80, health path `/health`, expected status 200.
- `.ebextensions/alb-redirect.config` overrides Beanstalk's existing port 80 listener
  to issue 301 HTTPS redirects preserving hostname, path and query. The bundle
  allowlist now includes this directory. The application release activates redirection.
- OIDC trust, artifact store, runtime version ownership, alerts, budget, isolated
  subnets and database placeholder remain. No database is provisioned.
- `APP_URL` defaults to `https://solomonrc.org`. Deployment checks redirection and
  exact `/health` release; the scheduled health workflow continues using `APP_URL`.
  No TLS verification bypass is introduced.

## Reconcile manual resources without duplicates

The manually created ALB SG and ACM certificate are referenced by parameters;
neither a new SG nor a new certificate resource is declared. Their lifecycle remains
external to CloudFormation. This is referencing existing resources, not a completed
CloudFormation ownership import.

The existing app SG's live ALB-only ingress has drifted from its old public HTTP
inline rule. CDK now declares the actual ALB-only rule, including its existing
`Allow HTTP from ALB` description. It preserves the SG's logical ID. Use a reviewed
drift-aware change set for this reconciliation: a traditional template-only update
could try to add that already-existing rule. Inspect the actual-versus-desired
comparison and all other drift before executing; do not delete/re-add the manual
rule merely to make a normal deployment pass.

Only two absent rules are added as separately managed resources: public 443 ingress
on the existing ALB SG, and TCP 80 egress from that SG to the original app SG. Its
existing public HTTP ingress and outbound 443 remain external and are not duplicated.
Re-read the live rules before approval execution; if someone has since added either
new rule, reconcile ownership before deploying to avoid a duplicate-rule error.
Beanstalk will create the only ALB and target group; CDK does not declare a duplicate.

## Approval-gated rollout to preserve the name intex-dev

Recreating this same-name environment requires downtime and removal of its current
EC2 instance and Beanstalk-managed resources, including the single-instance EIP.
The VPC, subnets, original app SG and the rest of the foundation remain.
A lower-downtime alternative requires a differently named parallel environment and
CI/CD retargeting; that alternative has not been implemented.

After explicit approval for recreation and the application release:

1. Re-read stack state, SG rules, certificate status, application version and artifacts.
   Record the old VersionLabel, environment ID, EIP and stack template. Prevent
   concurrent application deployments during the maintenance window.
2. Prepare and review a separate removal change set using the existing
   `EnvironmentEnabled=false` parameter and drift-aware reconciliation of the SG,
   retaining all other deployed parameter
   values. This removes only the environment and its conditional health alarm.
   Execute only with deletion approval. Do not destroy the stack or VPC.
3. Prepare and review the final template with `EnvironmentEnabled=true`, the existing
   SG/certificate parameter values, and the approved hostname. With the old
   environment gone, Beanstalk creates `intex-dev` with `LoadBalancerType=application`.
   Do not use the old `RuntimeEnvironmentId` for CI after recreation.
4. Immediately release the approved application bundle containing `.ebextensions`
   using an authorized operator, because creation initially runs the AWS sample.
   `/health` is not valid until the real application is installed. The initial
   sample also lacks the redirect extension. Review any release-time permission
   errors before changing IAM; existing deployment-role permissions were preserved.
5. Obtain the new EnvironmentId and update `RuntimeEnvironmentId` in the stack;
   the GitHub role's runtime S3/CloudFormation/Auto Scaling scopes use it.
   Obtain the new CNAME from `DescribeEnvironments` and the ALB from
   `DescribeEnvironmentResources`; `LoadBalancerEndpoint` output is the ALB DNS
   endpoint, not a promise of the stable Beanstalk CNAME.
6. Point `solomonrc.org` at the Beanstalk CNAME using the external DNS provider's
   supported apex ALIAS/ANAME/flattening mechanism. There is no Route 53 hosted zone
   in this account. Inspect existing DNS before any approved edit. Do not point DNS
   at the old instance IP, and do not test TLS against an AWS hostname that the
   certificate does not cover. DNS resolution was not verified in this session.
7. Set repository `APP_URL=https://solomonrc.org`; leave OIDC, bucket, account and
   Sydney region settings intact. Verify TLS, HTTP 301 with preserved path/query,
   healthy targets, exact release `/health`, Ready/Green and instance bounds.
   Re-run the existing application workflow and scheduled health check before
   ending the maintenance window. Restore normal deployment concurrency controls.

Rollback during this maintenance window may require recreating the prior single
instance environment, rebinding its new EnvironmentId and restoring DNS; it is not
an instant DNS rollback. Retain the old bundle and obtain approval before another
recreation. Do not deploy an old bundle lacking the extension into the ALB environment
without reviewing whether its removal would revert the listener redirect.

## Additional monthly cost, USD

AWS Price List API queried for Sydney; 730 hours/month, public On-Demand list rates,
before tax, credits and discounts. Rates: ALB $0.0252/hour, LCU $0.008/hour,
public IPv4 $0.005/address-hour, Linux t3.micro $0.0132/hour, gp3 $0.096/GB-month.

| Added item | Monthly estimate |
| --- | ---: |
| ALB hours | $18.40 |
| Two ALB public IPv4 addresses (minimum) | $7.30 |
| Added fixed ALB baseline | **$25.70** |
| Each average LCU sustained all month | $5.84 |
| Second t3.micro + 10 GiB gp3 + public IPv4, if running all month | $14.25 |

At one average LCU and one EC2 instance, additional spend is about **$31.54/month**.
At one average LCU with the second instance running all month, additional spend is
about **$45.78/month**. These are increments over the existing single instance.
ALB address growth, traffic/data transfer, CPU surplus credits, logs and storage
requests can add cost. The ACM certificate is non-exportable and AWS-issued; ALB
integration has no additional certificate fee. No NAT or RDS cost is added.
The existing $20 budget is unchanged and will be exceeded by the ALB baseline alone;
it is an alert, not a spending cap. Revisit its threshold separately if desired.

## Verification and limitations

TypeScript check and all 9 infrastructure assertions passed. All 10 application and
deployment tests passed with loopback access. The deployment success test exercises
the real application while mocking AWS and ALB/TLS transport. Bundle inspection
confirmed `.ebextensions/alb-redirect.config` at the ZIP root. Shell and JavaScript
syntax checks and `git diff --check` passed. CDK synthesized without AWS changes.

`cdk diff --template <downloaded-live-template> --method template` was reviewed:
two new rule resources, application SG ingress reconciliation, environment options,
three new parameters, HTTPS endpoint output and ALB endpoint output. No parent-stack
resource deletion, logical-ID replacement, IAM policy change, VPC or subnet change.
This is a template-only diff, not an executed change set or a claim that an in-place
update is accepted. AWS validation rejects that update as described above.
The initial release is live and HTTPS/redirect checks passed. Final CI verification
and runtime-permission rebinding are recorded in the completion evidence.

## Sources

- [AWS: configuring HTTP-to-HTTPS redirection](https://docs.aws.amazon.com/elasticbeanstalk/latest/dg/configuring-https-httpredirect.html)
- [AWS: load balancer type cannot be changed](https://repost.aws/knowledge-center/elastic-beanstalk-ami-configuration-error)
- [AWS: load balancer and instance security groups](https://docs.aws.amazon.com/elasticbeanstalk/latest/dg/using-features.managing.ec2.html)
- [AWS: drift-aware change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/drift-aware-change-sets.md)
- [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/)
- [VPC public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)
- [ACM pricing](https://aws.amazon.com/certificate-manager/pricing/)


## Deployment evidence — November 30, 2026

The approved removal change set deleted only the old environment and its health alarm.
The creation change set uses REVERT_DRIFT and SyncWithActual for the existing EC2 SG:
CloudFormation explicitly skipped the rule update because actual state matched desired
state. It created the two absent ALB rules and one dedicated Beanstalk ALB.

The replacement environment is `e-mmg5dezdkm`; the original Beanstalk CNAME was reused,
so the existing proxied Cloudflare apex and www records did not require editing.
Cloudflare origin encryption was inspected and remains Full. The ACM validation record
was preserved. Direct origin TLS verification used the solomonrc.org hostname with
curl --connect-to and normal certificate validation; public HTTPS was verified too.

The initial release `codex-alb-20261201-approval` returned status ok from `/health`.
The port 80 ALB listener returns HTTP 301 to HTTPS, preserving path and query. AWS
includes an explicit default :443 port in Location; the deployment verifier canonicalizes
URLs before comparing them. A regression test includes that exact ALB behavior.
The HTTPS listener uses the existing regional ACM certificate. The target group checks
HTTP `/health` on port 80, expects 200, and its instance target is healthy.

The ASG reports minimum 1, maximum 2, desired 1 and both existing public subnets.
Its running t3.micro uses only the original application SG; the ALB uses only
intex-alb-sg. DisableDefaultEC2SecurityGroup remains true. No VPC or subnet was replaced.
PR #16 merged after GitHub validation passed, including tests, audits, synthesis and
CloudFormation linting. Application automation remained paused during maintenance.
