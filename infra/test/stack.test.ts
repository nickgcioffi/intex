// Inspect the CloudFormation template produced by CDK to verify the stack's resources and policies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { IntexStack } from '../stack.js';
const template = () => Template.fromStack(new IntexStack(new App(), 'Test', { env: { account: '123456789012', region: 'ap-southeast-2' } }));
test('Beanstalk owns a dedicated ALB; no duplicate ALB, RDS or NAT gateway', () => {
  const t = template();
  for (const type of ['AWS::RDS::DBInstance', 'AWS::RDS::DBCluster', 'AWS::EC2::NatGateway', 'AWS::ElasticLoadBalancingV2::LoadBalancer']) t.resourceCountIs(type, 0);
  t.hasResourceProperties('AWS::ElasticBeanstalk::Environment', { OptionSettings: Match.arrayWith([
    { Namespace: 'aws:elasticbeanstalk:environment', OptionName: 'EnvironmentType', Value: 'LoadBalanced' },
    { Namespace: 'aws:ec2:instances', OptionName: 'InstanceTypes', Value: 't3.micro' },
    { Namespace: 'aws:elasticbeanstalk:cloudwatch:logs', OptionName: 'RetentionInDays', Value: '7' },
  ]) });
});
test('OIDC accepts only actual immutable repository subject and main', () => {
  template().hasResourceProperties('AWS::IAM::Role', { AssumeRolePolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
    Action: 'sts:AssumeRoleWithWebIdentity', Condition: { StringEquals: {
      'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
      'token.actions.githubusercontent.com:sub': 'repo:nickgcioffi@206786338/intex@1460597852:ref:refs/heads/main',
    } },
  })]) } });
});
test('private versioned artifact bucket, isolated DB subnets, budget and health alarm', () => {
  const t = template();
  t.hasResourceProperties('AWS::S3::Bucket', { VersioningConfiguration: { Status: 'Enabled' }, PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true } });
  t.resourceCountIs('AWS::EC2::Subnet', 4);
  t.resourceCountIs('AWS::Budgets::Budget', 1);
  t.resourceCountIs('AWS::CloudWatch::Alarm', 1);
});

test('enhanced health service policy uses the AWS service-role path', () => {
  template().hasResourceProperties('AWS::IAM::Role', { ManagedPolicyArns: Match.arrayWith([Match.objectLike({
    'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp('.*policy/service-role/AWSElasticBeanstalkEnhancedHealth')])]),
  })]) });
});

test('internal stack diagnostics require both project and exact environment tags', () => {
  template().hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
      Action: ['cloudformation:GetTemplate', 'cloudformation:DescribeStacks', 'cloudformation:DescribeStackResource', 'cloudformation:DescribeStackResources', 'cloudformation:DescribeStackEvents'],
      Condition: { StringEquals: {
        'aws:RequestedRegion': 'ap-southeast-2',
        'aws:ResourceTag/Project': 'intex',
        'aws:ResourceTag/elasticbeanstalk:environment-name': 'intex-dev',
      } },
    })]) },
  });
});

test('dormancy removes only live environment and health alarm, preserving foundation', () => {
  const t = template();
  const json = t.toJSON();
  assert.deepEqual(json.Conditions.EnvironmentActive, { 'Fn::Equals': [{ Ref: 'EnvironmentEnabled' }, 'true'] });
  const conditional = Object.values(json.Resources as Record<string, { Type: string; Condition?: string }>)
    .filter(resource => resource.Condition === 'EnvironmentActive').map(resource => resource.Type).sort();
  assert.deepEqual(conditional, ['AWS::CloudWatch::Alarm', 'AWS::ElasticBeanstalk::Environment']);
  for (const output of ['Endpoint', 'EnvironmentName']) assert.equal(json.Outputs[output].Condition, 'EnvironmentActive');
  for (const output of ['DeployRoleArn', 'ArtifactBucket', 'VpcId', 'ApplicationName']) assert.equal(json.Outputs[output].Condition, undefined);
  assert.equal(json.Parameters.EnvironmentEnabled.Default, 'true');
});

test('region restrictions and budget follow the target stack region', () => {
  const sydney = template().toJSON();
  assert.equal(JSON.stringify(sydney).includes('us-east-2'), false);
  template().hasResourceProperties('AWS::Budgets::Budget', { Budget: { BudgetName: 'intex-ap-southeast-2', CostFilters: { Region: ['ap-southeast-2'] } } });
  const ohio = Template.fromStack(new IntexStack(new App(), 'OhioTest', { env: { account: '123456789012', region: 'us-east-2' } }));
  ohio.hasResourceProperties('AWS::Budgets::Budget', { Budget: { BudgetName: 'intex-us-east-2', CostFilters: { Region: ['us-east-2'] } } });
});

test('deployment can ensure only its seven environment log groups', () => {
  template().hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({
      Action: ['logs:CreateLogGroup', 'logs:PutRetentionPolicy'],
      Resource: ['web.stdout.log', 'nginx/access.log', 'nginx/error.log', 'eb-engine.log', 'eb-hooks.log', 'httpd/access_log', 'httpd/error_log'].map(path => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:logs:ap-southeast-2:123456789012:log-group:/aws/elasticbeanstalk/intex-dev/var/log/${path}`]] })),
      Condition: { StringEquals: { 'aws:RequestedRegion': 'ap-southeast-2' } },
    })]) },
  });
});


test('conversion keeps VPC, instance security group, both public subnets and explicit ALB group', () => {
  const json = template().toJSON();
  const options = json.Resources.Environment.Properties.OptionSettings;
  const value = (ns: string, name: string) => options.find((o: any) => o.Namespace === ns && o.OptionName === name)?.Value;
  assert.equal(value('aws:elasticbeanstalk:environment', 'LoadBalancerType'), 'application');
  assert.deepEqual(value('aws:elbv2:loadbalancer', 'SecurityGroups'), { Ref: 'AlbSecurityGroupId' });
  assert.deepEqual(value('aws:elbv2:loadbalancer', 'ManagedSecurityGroup'), { Ref: 'AlbSecurityGroupId' });
  assert.equal(value('aws:autoscaling:launchconfiguration', 'DisableDefaultEC2SecurityGroup'), 'true');
  const sg = Object.entries<any>(json.Resources).find(([, r]) => r.Type === 'AWS::EC2::SecurityGroup' && r.Properties.GroupDescription === 'INTEX application: HTTP only; no SSH')!;
  assert.deepEqual(value('aws:autoscaling:launchconfiguration', 'SecurityGroups'), { 'Fn::GetAtt': [sg[0], 'GroupId'] });
  assert.deepEqual(sg[1].Properties.SecurityGroupIngress, [{ Description: 'Allow HTTP from ALB', FromPort: 80, IpProtocol: 'tcp', SourceSecurityGroupId: { Ref: 'AlbSecurityGroupId' }, ToPort: 80 }]);
  assert.equal(value('aws:autoscaling:asg', 'MinSize'), '1');
  assert.equal(value('aws:autoscaling:asg', 'MaxSize'), '2');
  const subnets = value('aws:ec2:vpc', 'Subnets');
  assert.deepEqual(value('aws:ec2:vpc', 'ELBSubnets'), subnets);
  assert.equal(subnets['Fn::Join'][1].filter((part: any) => part.Ref).length, 2);
  assert.equal(value('aws:elasticbeanstalk:environment:process:default', 'HealthCheckPath'), '/health');
  assert.equal(value('aws:elbv2:listener:443', 'Protocol'), 'HTTPS');
  assert.deepEqual(value('aws:elbv2:listener:443', 'SSLCertificateArns'), { Ref: 'HttpsCertificateArn' });
  assert.equal(json.Resources.Environment.Properties.VersionLabel, undefined);
  assert.equal(Object.values<any>(json.Resources).filter(r => r.Type === 'AWS::EC2::VPC')[0].Properties.CidrBlock, '10.42.0.0/16');
  assert.equal(json.Parameters.AlbSecurityGroupId.Default, 'sg-08a0fc48325fe0ba2');
  assert.equal(json.Resources.AlbHttpsIngress.Properties.FromPort, 443);
  assert.equal(json.Resources.AlbHttpEgress.Properties.ToPort, 80);
});
