# intex
The INTEX project for BYU IS Fall 2026

## AWS Infrastructure

Our INTEX application is hosted on Amazon Web Services (AWS). The following services support application hosting, database management, security, and monitoring.

| AWS Service | Purpose | Priority |
|---|---|---|
| **AWS Elastic Beanstalk** | Deploys and manages the Node.js/Express application. | Required |
| **Amazon EC2** | Provides the compute resources used by Elastic Beanstalk. | Required |
| **Amazon RDS (PostgreSQL)** | Hosts the application's relational PostgreSQL database. | Required |
| **AWS Identity and Access Management (IAM)** | Manages team member accounts, roles, and permissions. | Required |
| **Amazon VPC** | Provides networking and security groups for the application and database. | Required |
| **Amazon CloudWatch** | Monitors application performance, logs, and infrastructure health. | Recommended |
| **AWS Budgets** | Tracks spending and sends alerts to help manage AWS credits. | Recommended |
| **AWS Certificate Manager (ACM)** | Manages SSL/TLS certificates for HTTPS with supported AWS integrations. | Optional |
| **Amazon Route 53** | Manages DNS records for a custom domain. | Optional |
| **AWS Secrets Manager** | Securely stores database passwords, API keys, and other secrets. | Optional |
| **Amazon S3** | Stores uploaded files, images, and other application assets. | Optional |

### Deployment Architecture

```text
Users
  |
  v
AWS Elastic Beanstalk
  |
  +-- Amazon EC2
  |     |
  |     +-- Node.js / Express Application
  |     |
  |     +-- Amazon RDS (PostgreSQL)
  |
  +-- Amazon CloudWatch

Supporting Services:
- IAM: Team access and permissions
- VPC: Networking and security groups
- AWS Budgets: Cost monitoring
- GitHub: Source control and collaboration
```

### Deployment Workflow

1. Develop and test the application locally.
2. Push code changes to GitHub.
3. Package the application for Elastic Beanstalk.
4. Deploy the new application version to AWS.
5. Verify connectivity to PostgreSQL.
6. Monitor application health and logs through AWS.

### Cost Management

The project uses AWS promotional credits to offset eligible infrastructure expenses. Resources should be sized appropriately, monitored through AWS Budgets, and terminated when no longer needed.

## CI/CD implementation

The architecture above is the project roadmap. The initial implementation deliberately
runs **only a placeholder application**; **RDS is not provisioned** and PostgreSQL is
not yet part of deployment verification.

- Node.js 26 / Express: `npm ci`, `npm test`, `npm start` (port 5000).
- `GET /health` returns `{"status":"ok","version":"local"}` locally and the release
  identifier when deployed. `GET /` identifies the project.
- Pull requests run application tests, dependency audits, CDK checks, infrastructure
  assertions, synthesis and deployment packaging without AWS credentials.
- Pushes to `main` repeat checks, obtain a short-lived AWS role through GitHub OIDC,
  upload a versioned bundle, deploy to `intex-dev` in `ap-southeast-2` (Sydney), and verify both
  Beanstalk health and the exact release served by `/health`.
- Deployment is intentionally inactive until the owner approves infrastructure,
  provisions the stack and sets `DEPLOY_ENABLED=true` in GitHub repository variables.
- The proposed Sydney environment uses a dedicated Application Load Balancer with
  HTTPS for `solomonrc.org`, HTTP-to-HTTPS redirection and 1–2 `t3.micro` instances.
  See [the ALB conversion review](docs/ALB-CONVERSION.md) for the approval-gated rollout.
  Application deployments retain `AllAtOnce` and can cause brief downtime.

See [the operations runbook](docs/OPERATIONS.md) for AWS setup, GitHub configuration,
team onboarding, testing, rollback, PostgreSQL preparation, costs and teardown.
See [validation evidence](docs/VALIDATION.md) for what has actually been verified.

## Before INTEX starts: November 30, 2026

The deployment foundation is already implemented and has passed a real GitHub OIDC
deployment. It can remain dormant before the project starts: PR checks continue,
while the application environment and its running-server costs are removed through
an explicit `EnvironmentEnabled=false` infrastructure change. IAM/OIDC, networking,
artifacts, application versions, the confirmed SNS subscription and budget remain.

See [dormancy and November 30 activation](docs/DORMANCY.md). Deactivation requires
approval before resource removal; activation requires approval before paid resources
are recreated. No automatic November 30 provisioning is scheduled.

## Deployment region: Sydney

The group selected `ap-southeast-2` on November 30. Infrastructure synthesis and
deployment default to Sydney, with GitHub's `AWS_REGION` repository variable selecting
the deployment region. IAM permissions and the regional budget follow the stack's
region. A separate regional stack is provisioned; Ohio resources are not moved or
deleted automatically. Historical Ohio validation evidence remains documented.
