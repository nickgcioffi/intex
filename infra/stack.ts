// Define the AWS resources and permissions needed to deploy and monitor the INTEX app.
import {
  Stack, StackProps, CfnOutput, CfnParameter, CfnCondition, Fn,
  BootstraplessSynthesizer, RemovalPolicy, Duration, Tags,
  aws_ec2 as ec2, aws_iam as iam, aws_s3 as s3,
  aws_elasticbeanstalk as eb, aws_cloudwatch as cw,
  aws_sns as sns, aws_sns_subscriptions as subscriptions, aws_cloudwatch_actions as actions,
  aws_budgets as budgets,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export class IntexStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    // No CDK assets or account-wide bootstrap stack required.
    super(scope, id, { ...props, synthesizer: new BootstraplessSynthesizer() });
    this.templateOptions.description = 'INTEX ALB-backed Node.js deployment. No database or NAT gateway.';
    Tags.of(this).add('Project', 'intex');
    // Use deployment parameters for resources and settings that differ between AWS environments.
    const albSecurityGroupId = new CfnParameter(this, 'AlbSecurityGroupId', {
      type: 'AWS::EC2::SecurityGroup::Id', default: 'sg-08a0fc48325fe0ba2',
      description: 'Existing intex-alb-sg in the INTEX VPC; referenced, never recreated.',
    });
    const certificateArn = new CfnParameter(this, 'HttpsCertificateArn', {
      type: 'String', default: 'arn:aws:acm:ap-southeast-2:600138214348:certificate/4c65dd81-79ac-4286-ab4e-26e687e8d64a',
      allowedPattern: 'arn:[^:]+:acm:[^:]+:[0-9]{12}:certificate/[a-f0-9-]+',
      description: 'Existing issued regional ACM certificate covering the application hostname.',
    });
    const hostname = new CfnParameter(this, 'ApplicationHostname', {
      type: 'String', default: 'solomonrc.org', allowedPattern: '[a-z0-9][a-z0-9.-]+\\.[a-z]{2,}',
      description: 'Certificate-covered DNS name, pointed to the Beanstalk CNAME at the external DNS provider.',
    });
    const email = new CfnParameter(this, 'AlertEmail', { type: 'String', allowedPattern: '[^@\\s]+@[^@\\s]+\\.[^@\\s]+', description: 'Team owner email for budget and health alerts.' });
    const environmentEnabled = new CfnParameter(this, 'EnvironmentEnabled', {
      type: 'String', default: 'true', allowedValues: ['true', 'false'],
      description: 'false removes only the live environment and health alarm; the CI/CD foundation remains.',
    });
    const environmentActive = new CfnCondition(this, 'EnvironmentActive', {
      expression: Fn.conditionEquals(environmentEnabled.valueAsString, 'true'),
    });
    const runtimeEnvironmentId = new CfnParameter(this, 'RuntimeEnvironmentId', { type: 'String', default: 'unconfigured', allowedPattern: '(unconfigured|e-[a-z0-9]+)', description: 'After initial environment creation, bind its actual EB EnvironmentId before enabling GitHub deployment.' });
    const createProvider = new CfnParameter(this, 'CreateOidcProvider', { type: 'String', default: 'false', allowedValues: ['true', 'false'], description: 'Set true ONLY after confirming the account has no GitHub OIDC provider.' });
    const providerCondition = new CfnCondition(this, 'NeedsProvider', { expression: Fn.conditionEquals(createProvider.valueAsString, 'true') });
    const oidc = new iam.CfnOIDCProvider(this, 'GitHubProvider', {
      url: 'https://token.actions.githubusercontent.com', clientIdList: ['sts.amazonaws.com'],
    });
    oidc.cfnOptions.condition = providerCondition;
    oidc.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const providerArn = Fn.conditionIf(providerCondition.logicalId, oidc.ref,
      `arn:${this.partition}:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`).toString();
    // Create the network and decide which traffic can reach application resources.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/16'), maxAzs: 2, natGateways: 0,
      subnetConfiguration: [
        { name: 'public-app', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'isolated-database', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const appSg = new ec2.SecurityGroup(this, 'ApplicationSecurityGroup', { vpc, description: 'INTEX application: HTTP only; no SSH' });
    // Keep the original logical ID and adopt its manually corrected inline rule.
    // The existing HTTP ingress on intex-alb-sg stays externally owned.
    appSg.addIngressRule(ec2.Peer.securityGroupId(albSecurityGroupId.valueAsString), ec2.Port.tcp(80), 'Allow HTTP from ALB');
    const albHttpsIngress = new ec2.CfnSecurityGroupIngress(this, 'AlbHttpsIngress', {
      groupId: albSecurityGroupId.valueAsString, ipProtocol: 'tcp', fromPort: 443, toPort: 443,
      cidrIp: '0.0.0.0/0', description: 'Public HTTPS to INTEX ALB',
    });
    const albHttpEgress = new ec2.CfnSecurityGroupEgress(this, 'AlbHttpEgress', {
      groupId: albSecurityGroupId.valueAsString, ipProtocol: 'tcp', fromPort: 80, toPort: 80,
      destinationSecurityGroupId: appSg.securityGroupId, description: 'HTTP and health checks to INTEX instances',
    });
    const dbSg = new ec2.SecurityGroup(this, 'FutureDatabaseSecurityGroup', { vpc, description: 'Reserved for future approved RDS; no database provisioned' });
    dbSg.addIngressRule(appSg, ec2.Port.tcp(5432), 'PostgreSQL from application only');
    // Store versioned application bundles for Elastic Beanstalk deployments.
    const artifacts = new s3.Bucket(this, 'Artifacts', {
      encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });
    const instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AWSElasticBeanstalkWebTier')],
    });
    artifacts.grantRead(instanceRole);
    const profile = new iam.CfnInstanceProfile(this, 'InstanceProfile', { roles: [instanceRole.roleName] });
    const serviceRole = new iam.Role(this, 'ServiceRole', {
      assumedBy: new iam.ServicePrincipal('elasticbeanstalk.amazonaws.com', { conditions: { StringEquals: { 'sts:ExternalId': 'elasticbeanstalk' } } }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSElasticBeanstalkEnhancedHealth')],
    });
    // Define the Elastic Beanstalk app and its optional running environment.
    const application = new eb.CfnApplication(this, 'Application', { applicationName: 'intex', description: 'BYU IS INTEX placeholder and future application' });
    const option = (namespace: string, optionName: string, value: string) => ({ namespace, optionName, value });
    const environment = new eb.CfnEnvironment(this, 'Environment', {
      applicationName: application.ref, environmentName: 'intex-dev',
      solutionStackName: '64bit Amazon Linux 2023 v6.12.4 running Node.js 26',
      // Omitted VersionLabel intentionally: GitHub owns application version updates.
      // Initial creation runs the AWS sample until the first app deploy.
      optionSettings: [
        option('aws:elasticbeanstalk:environment', 'EnvironmentType', 'LoadBalanced'),
        option('aws:elasticbeanstalk:environment', 'LoadBalancerType', 'application'),
        option('aws:elbv2:loadbalancer', 'SecurityGroups', albSecurityGroupId.valueAsString),
        option('aws:elbv2:loadbalancer', 'ManagedSecurityGroup', albSecurityGroupId.valueAsString),
        option('aws:elbv2:listener:default', 'ListenerEnabled', 'true'),
        option('aws:elbv2:listener:443', 'ListenerEnabled', 'true'),
        option('aws:elbv2:listener:443', 'Protocol', 'HTTPS'),
        option('aws:elbv2:listener:443', 'SSLCertificateArns', certificateArn.valueAsString),
        option('aws:elasticbeanstalk:environment:process:default', 'Port', '80'),
        option('aws:elasticbeanstalk:environment:process:default', 'Protocol', 'HTTP'),
        option('aws:elasticbeanstalk:environment:process:default', 'HealthCheckPath', '/health'),
        option('aws:elasticbeanstalk:environment:process:default', 'MatcherHTTPCode', '200'),
        option('aws:elasticbeanstalk:environment', 'ServiceRole', serviceRole.roleArn),
        option('aws:autoscaling:launchconfiguration', 'IamInstanceProfile', profile.ref),
        option('aws:autoscaling:launchconfiguration', 'SecurityGroups', appSg.securityGroupId),
        option('aws:autoscaling:launchconfiguration', 'DisableDefaultEC2SecurityGroup', 'true'),
        option('aws:autoscaling:launchconfiguration', 'DisableIMDSv1', 'true'),
        option('aws:autoscaling:launchconfiguration', 'RootVolumeType', 'gp3'),
        option('aws:autoscaling:launchconfiguration', 'RootVolumeSize', '10'),
        option('aws:ec2:instances', 'InstanceTypes', 't3.micro'),
        option('aws:autoscaling:asg', 'MinSize', '1'), option('aws:autoscaling:asg', 'MaxSize', '2'),
        option('aws:ec2:vpc', 'VPCId', vpc.vpcId),
        option('aws:ec2:vpc', 'Subnets', vpc.publicSubnets.map(s => s.subnetId).join(',')),
        option('aws:ec2:vpc', 'ELBSubnets', vpc.publicSubnets.map(s => s.subnetId).join(',')),
        option('aws:ec2:vpc', 'ELBScheme', 'public'),
        option('aws:ec2:vpc', 'AssociatePublicIpAddress', 'true'),
        option('aws:elasticbeanstalk:application:environment', 'NODE_ENV', 'production'),
        option('aws:elasticbeanstalk:application:environment', 'PORT', '5000'),
        option('aws:elasticbeanstalk:command', 'DeploymentPolicy', 'AllAtOnce'),
        option('aws:elasticbeanstalk:command', 'Timeout', '600'),
        option('aws:elasticbeanstalk:healthreporting:system', 'SystemType', 'enhanced'),
        option('aws:elasticbeanstalk:cloudwatch:logs', 'StreamLogs', 'true'),
        option('aws:elasticbeanstalk:cloudwatch:logs', 'RetentionInDays', '7'),
        option('aws:elasticbeanstalk:cloudwatch:logs', 'DeleteOnTerminate', 'true'),
        option('aws:elasticbeanstalk:managedactions', 'ManagedActionsEnabled', 'false'),
      ],
    });
    environment.cfnOptions.condition = environmentActive;
    environment.node.addDependency(albHttpsIngress, albHttpEgress);
    // The instance's source-bundle permission must exist before EC2 bootstraps.
    environment.node.addDependency(instanceRole.node.findChild('DefaultPolicy'));
    // Allow the GitHub workflow to assume a role with permissions for this deployment.
    const deployRole = new iam.Role(this, 'GitHubDeployRole', {
      assumedBy: new iam.FederatedPrincipal(providerArn, { StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': 'repo:nickgcioffi@206786338/intex@1460597852:ref:refs/heads/main',
      } }, 'sts:AssumeRoleWithWebIdentity'), maxSessionDuration: Duration.hours(1),
    });
    const appArn = `arn:${this.partition}:elasticbeanstalk:${this.region}:${this.account}:application/intex`;
    const envArn = `arn:${this.partition}:elasticbeanstalk:${this.region}:${this.account}:environment/intex/intex-dev`;
    const versionArn = `arn:${this.partition}:elasticbeanstalk:${this.region}:${this.account}:applicationversion/intex/*`;
    const regionCondition = { StringEquals: { 'aws:RequestedRegion': this.region } };
    // Node.js deployment ensures its platform log groups even when they already exist.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:PutRetentionPolicy'],
      resources: ['web.stdout.log', 'nginx/access.log', 'nginx/error.log',
        'eb-engine.log', 'eb-hooks.log', 'httpd/access_log', 'httpd/error_log']
        .map(path => `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/elasticbeanstalk/intex-dev/var/log/${path}`),
      conditions: regionCondition,
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['elasticbeanstalk:CreateApplicationVersion'], resources: [appArn, versionArn], conditions: regionCondition }));
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['elasticbeanstalk:UpdateEnvironment'], resources: [envArn, versionArn], conditions: regionCondition }));
    // Describe APIs do not all support resource-level authorization; read only.
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['elasticbeanstalk:DescribeEnvironments', 'elasticbeanstalk:DescribeEvents', 'elasticbeanstalk:DescribeApplicationVersions'], resources: ['*'], conditions: regionCondition }));
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['s3:PutObject', 's3:GetObject', 's3:GetObjectAcl'], resources: [artifacts.arnForObjects('releases/*')] }));
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['s3:ListBucket', 's3:GetBucketLocation'], resources: [artifacts.bucketArn] }));
    // UpdateEnvironment checks/ensures its regional EB service bucket even when it exists.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:CreateBucket', 's3:PutBucketOwnershipControls', 's3:ListBucket', 's3:GetBucketPolicy', 's3:GetBucketLocation'],
      resources: [`arn:${this.partition}:s3:::elasticbeanstalk-${this.region}-${this.account}`],
      conditions: regionCondition,
    }));
    // Beanstalk copies application bundles/extensions into its regional runtime store.
    // The environment ID is allocated by EB; the application segment remains exact.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:GetObjectAcl', 's3:PutObject', 's3:PutObjectAcl', 's3:DeleteObject'],
      resources: [
        `arn:${this.partition}:s3:::elasticbeanstalk-${this.region}-${this.account}/resources/environments/${runtimeEnvironmentId.valueAsString}/_runtime/*`,
        `arn:${this.partition}:s3:::elasticbeanstalk-${this.region}-${this.account}/resources/_runtime/*/intex/*`,
      ],
    }));
    // EB's allocated stack ID changes on rebuild; require both project and env tags.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:GetTemplate', 'cloudformation:DescribeStacks', 'cloudformation:DescribeStackResource', 'cloudformation:DescribeStackResources', 'cloudformation:DescribeStackEvents'],
      resources: [`arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/awseb-${runtimeEnvironmentId.valueAsString}-stack/*`],
      conditions: { StringEquals: {
        'aws:RequestedRegion': this.region,
        'aws:ResourceTag/Project': 'intex',
        'aws:ResourceTag/elasticbeanstalk:environment-name': 'intex-dev',
      } },
    }));
    // ACL metadata checks also cover EB marker/manifest objects outside the app prefix.
    // This does not permit reading their object bodies or changing their ACLs.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObjectAcl'],
      resources: [`arn:${this.partition}:s3:::elasticbeanstalk-${this.region}-${this.account}/*`],
    }));
    // These discovery APIs cannot be restricted to individual resources.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:DescribeAutoScalingGroups', 'autoscaling:DescribeScalingActivities',
        'ec2:DescribeInstances', 'ec2:DescribeAddresses', 'ec2:DescribeAvailabilityZones',
        'ec2:DescribeImages', 'ec2:DescribeSubnets', 'ec2:DescribeSecurityGroups',
        'ec2:DescribeLaunchTemplates', 'ec2:DescribeLaunchTemplateVersions'],
      resources: ['*'], conditions: regionCondition,
    }));
    // CloudTrail from the successful deployment shows these lifecycle calls.
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudformation:UpdateStack'],
      resources: [`arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/awseb-${runtimeEnvironmentId.valueAsString}-stack/*`],
      conditions: { StringEquals: {
        'aws:RequestedRegion': this.region, 'aws:ResourceTag/Project': 'intex',
        'aws:ResourceTag/elasticbeanstalk:environment-name': 'intex-dev',
      } },
    }));
    deployRole.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:SuspendProcesses', 'autoscaling:ResumeProcesses'],
      resources: [`arn:${this.partition}:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/awseb-${runtimeEnvironmentId.valueAsString}-stack-AWSEBAutoScalingGroup-*`],
      conditions: { StringEquals: {
        'aws:RequestedRegion': this.region, 'autoscaling:ResourceTag/Project': 'intex',
        'autoscaling:ResourceTag/elasticbeanstalk:environment-name': 'intex-dev',
      } },
    }));
    // Send application health alerts through the same notification topic used by the stack.
    const topic = new sns.Topic(this, 'Alerts');
    topic.addSubscription(new subscriptions.EmailSubscription(email.valueAsString));
    const alarm = new cw.Alarm(this, 'HealthAlarm', {
      metric: new cw.Metric({ namespace: 'AWS/ElasticBeanstalk', metricName: 'EnvironmentHealth', dimensionsMap: { EnvironmentName: 'intex-dev' }, period: Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 10, comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 2,
      treatMissingData: cw.TreatMissingData.MISSING,
    });
    (alarm.node.defaultChild as cw.CfnAlarm).cfnOptions.condition = environmentActive;
    alarm.addAlarmAction(new actions.SnsAction(topic));
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: { budgetName: `intex-${this.region}`, budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: 20, unit: 'USD' }, costFilters: { Region: [this.region] } },
      notificationsWithSubscribers: [80, 100].map(threshold => ({ notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: email.valueAsString }] })),
    });
    for (const [key, value] of Object.entries({ EnvironmentEnabled: environmentEnabled.valueAsString, DeployRoleArn: deployRole.roleArn, ArtifactBucket: artifacts.bucketName, RuntimeEnvironmentId: runtimeEnvironmentId.valueAsString, ApplicationName: application.ref, EnvironmentName: environment.ref, Endpoint: `https://${hostname.valueAsString}`, LoadBalancerEndpoint: environment.attrEndpointUrl, VpcId: vpc.vpcId, FutureDatabaseSecurityGroup: dbSg.securityGroupId, IsolatedDatabaseSubnets: vpc.isolatedSubnets.map(s => s.subnetId).join(',') })) new CfnOutput(this, `${key}Output`, { value, condition: ['EnvironmentName', 'Endpoint', 'LoadBalancerEndpoint'].includes(key) ? environmentActive : undefined }).overrideLogicalId(key);
  }
}
