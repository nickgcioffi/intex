// Create the CDK app and register the stack that defines the deployment resources.
import { App } from 'aws-cdk-lib';
import { IntexStack } from './stack.js';
const app = new App();
const region = app.node.tryGetContext('region') || 'ap-southeast-2';
if (!['ap-southeast-2', 'us-east-2'].includes(region)) throw new Error('Unsupported INTEX region');
new IntexStack(app, 'IntexPipeline', { env: { region } });
