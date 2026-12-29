import {
  CfnOutput,
  CfnParameter,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  aws_cognito,
  aws_dynamodb,
  aws_ec2,
  aws_ecs,
  aws_iam,
  aws_lambda,
  aws_lambda_nodejs,
  aws_logs,
  aws_s3,
} from "aws-cdk-lib";
import * as aws_acm from "aws-cdk-lib/aws-certificatemanager";
import * as aws_ecr from "aws-cdk-lib/aws-ecr";
import * as aws_elasticloadbalancingv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as aws_route53 from "aws-cdk-lib/aws-route53";
import * as aws_route53_targets from "aws-cdk-lib/aws-route53-targets";
import * as cdk from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import * as amplify from "aws-cdk-lib/aws-amplify";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpUserPoolAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import { SqsDlq } from "aws-cdk-lib/aws-lambda-event-sources";
import { Construct } from "constructs";
import * as path from "path";

const BACKEND_DIR = path.join(__dirname, "..", "..", "backend");

const DEFAULT_OCR_MODEL_ID = "qwen.qwen3-vl-235b-a22b"; // plain id, verified callable (the us.-prefixed profile form is NOT available in this account)
// Titan v2 embedding model for the vector index (chat/search step 1). The
// plain id form; verified callable like the OCR model (see vector-check.mjs).
const DEFAULT_EMBED_MODEL_ID = "amazon.titan-embed-text-v2:0";
// Chat model (config-swappable like ocrModelId/embedModelId). Nova 2 Lite:
// Amazon Nova text models are callable in this account (Anthropic models are
// NOT — profiles exist but invokes are denied), and Nova 2 Lite was verified
// live via Converse end-to-end: plain reply, and toolUse emission with
// toolConfig (2026-12-28). Deploy with `-c chatModelId=<id>` to try another
// model, e.g. `us.anthropic.claude-sonnet-5-6` if account access ever opens.
const DEFAULT_CHAT_MODEL_ID = "us.amazon.nova-2-lite-v1:0";
const DEV_ORIGINS = ["http://localhost:5173", "https://localhost:5173"];

export interface SaucyChefStackProps extends StackProps {
  /** Amplify web origin for CORS lock-down. Undefined = first deploy (CORS "*" fallback). */
  readonly webOrigin?: string;
  /** Override the OCR model id (`cdk deploy -c ocrModelId=<id>`). */
  readonly ocrModelId?: string;
  /** Override the Titan embedding model id (`cdk deploy -c embedModelId=<id>`). */
  readonly embedModelId?: string;
  /** Override the chat text model id (`cdk deploy -c chatModelId=<id>`). */
  readonly chatModelId?: string;
}

export class SaucyChefStack extends Stack {
  constructor(scope: Construct, id: string, props: SaucyChefStackProps) {
    super(scope, id, props);

    // ------------------------------------------------------- model parameter
    // Also surfaced as a template parameter so the value is recorded in the
    // template; the Lambda env + IAM grant use the concrete synth-time value
    // (context prop or the same default).
    new CfnParameter(this, "ocrModelId", {
      type: "String",
      default: props.ocrModelId ?? DEFAULT_OCR_MODEL_ID,
      description: "Bedrock model id used by the OCR processor Lambda (env OCR_MODEL_ID)",
    });
    const ocrModelId = props.ocrModelId ?? DEFAULT_OCR_MODEL_ID;
    const modelArn = `arn:${this.partition}:bedrock:${this.region}::foundation-model/${ocrModelId}`;

    // --------------------------------------------------- embedding model
    // Titan v2 for the recipe vector index (config-swappable like ocrModelId).
    new CfnParameter(this, "embedModelId", {
      type: "String",
      default: props.embedModelId ?? DEFAULT_EMBED_MODEL_ID,
      description: "Bedrock embedding model id (EMBED_MODEL_ID) for the recipeVectors index",
    });
    const embedModelId = props.embedModelId ?? DEFAULT_EMBED_MODEL_ID;
    const embedModelArn = `arn:${this.partition}:bedrock:${this.region}::foundation-model/${embedModelId}`;
    // --------------------------------------------------- chat model
    new CfnParameter(this, "chatModelId", {
      type: "String",
      default: props.chatModelId ?? DEFAULT_CHAT_MODEL_ID,
      description: "Bedrock text model id (CHAT_MODEL_ID) for the chat/voice assistant",
    });
    const chatModelId = props.chatModelId ?? DEFAULT_CHAT_MODEL_ID;
    const chatModelArn = `arn:${this.partition}:bedrock:${this.region}::foundation-model/${chatModelId}`;
    // Cross-region inference profiles are invoked through a second ARN.
    const chatProfileArn = `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${chatModelId}`;

    // --------------------------------------------------------------- DynamoDB
    const table = new aws_dynamodb.TableV2(this, "Table", {
      partitionKey: { name: "PK", type: aws_dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: aws_dynamodb.AttributeType.STRING },
      billing: aws_dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Deletion protection is deliberately OFF for the MVP so `cdk destroy`
      // needs no manual step. Turn it on before real data lands (PITR is on).
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
      // Stream feeds the embed-recipe Lambda (chat/search step 1). Enabling a
      // stream on the live table is additive; PITR protects the data.
      dynamoStream: aws_dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // Vector index `recipeVectors` (512 dims, COSINE). Declared on the L1
    // resource: CDK 2.279 maps TableV2 onto AWS::DynamoDB::GlobalTable, whose
    // L1 (typed CfnTable here) accepts VectorIndexes + extra
    // AttributeDefinitions that the L2 props alone cannot express. `vecOwner`
    // is the index's HASH search key — pinned by every search to the verified
    // Cognito sub (it is NOT an IAM boundary: dynamodb:SearchVectors is not
    // scoping by LeadingKeys, so only the search/embed Lambdas get that action).
    const cfnTable = table.node.defaultChild as unknown as aws_dynamodb.CfnTable;
    cfnTable.attributeDefinitions = [
      { attributeName: "PK", attributeType: "S" },
      { attributeName: "SK", attributeType: "S" },
      { attributeName: "vecOwner", attributeType: "S" },
    ];
    cfnTable.vectorIndexes = [
      {
        indexName: "recipeVectors",
        dimensions: 512,
        distanceFunction: "COSINE",
        vectorAttribute: { attributeName: "embedding" },
        searchSchema: [{ attributeName: "vecOwner", searchSchemaElementType: "HASH" }],
        projection: { projectionType: "KEYS_ONLY" },
      },
    ];

    // -------------------------------------------------------------------- S3
    // Shared CORS origins (S3 presigned POST/GET need bucket CORS too — the
    // browser enforces it against the bucket, not the API Gateway).
    // `webOrigin` accepts a comma-separated list (Amplify branch URL plus
    // e.g. a custom domain); extra custom origins must be listed there:
    const allowedOrigins = props.webOrigin
      ? [...props.webOrigin.split(",").map((s) => s.trim()).filter(Boolean), ...DEV_ORIGINS]
      : ["*"];
    const bucket = new aws_s3.Bucket(this, "Images", {
      versioned: true,
      encryption: aws_s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: aws_s3.BlockPublicAccess.BLOCK_ALL,
      // Direct browser uploads: presigned POST from the SPA (and presigned
      // GETs, e.g. fetch-based image loads).
      cors: [
        {
          allowedMethods: [aws_s3.HttpMethods.POST, aws_s3.HttpMethods.GET],
          allowedOrigins,
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
      removalPolicy: RemovalPolicy.DESTROY, // MVP: destroy wipes objects (autoDeleteObjects below)
      autoDeleteObjects: true,
    });

    // --------------------------------------------------------------- Cognito
    const userPool = new aws_cognito.UserPool(this, "UserPool", {
      userPoolName: "saucy-chef-mvp",
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 8,
        requireSymbols: false,
        requireDigits: true,
        requireUppercase: false,
        requireLowercase: false,
      },
      accountRecovery: aws_cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const client = userPool.addClient("WebClient", {
      userPoolClientName: "saucy-chef-web",
      generateSecret: false,
      authFlows: {
        userSrp: true, // what Amplify JS v6 uses in the SPA
        userPassword: true, // USER_PASSWORD_AUTH (smoke tests)
        adminUserPassword: true, // ADMIN_USER_PASSWORD_AUTH (smoke tests)
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      readAttributes: new aws_cognito.ClientAttributes()
        .withStandardAttributes({ email: true, emailVerified: true }),
      writeAttributes: new aws_cognito.ClientAttributes()
        .withStandardAttributes({ email: true }),
    });

    // --------------------------------------------------------------- Amplify
    const amplifyApp = new amplify.CfnApp(this, "AmplifyApp", {
      name: "saucy-chef-spa",
      description: "saucy-chef web SPA (manually deployed zip)",
      platform: "WEB",
      // SPA rewrite, exactly as the Amplify console's per-branch SPA toggle
      // sets it: 200-rewrite for extensionless SPA paths only (the regexp
      // excludes real asset extensions so /assets/* still resolves).
      customRules: [
        {
          source:
            "</^[^.]+$|\\.(?!(css|gif|ico|jpg|jpeg|png|svg|txt|eot|woff|woff2|ttf|map|json|webp|mjs|wasm|webmanifest)$)([?%/+].*)?$/>",
          target: "/index.html",
          status: "200",
        },
      ],
    });
    const branch = new amplify.CfnBranch(this, "MainBranch", {
      appId: amplifyApp.attrAppId,
      branchName: "main",
      enableAutoBuild: false, // built zip deployed manually (scripts/deploy-frontend.sh)
    });
    const webOriginOutput = `https://main.${amplifyApp.attrDefaultDomain}`;

    // --------------------------------------------------------------- Lambdas
    const env = {
      TABLE_NAME: table.tableName,
      BUCKET_NAME: bucket.bucketName,
    };
    const commonBundling = { minify: false, sourceMap: true } as const;

    // Explicit log groups with one-week retention (cheaper than the shared
    // logRetention custom resource, which caused a circular dependency once
    // the lambdas reference each other via env vars / invoke grants).
    const weekLog = (id: string) =>
      new logs.LogGroup(this, id, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
    const processorLog = weekLog("ProcessorLog");
    const apiLog = weekLog("ApiLog");

    const processor = new aws_lambda_nodejs.NodejsFunction(this, "Processor", {
      runtime: aws_lambda.Runtime.NODEJS_26_X,
      entry: path.join(BACKEND_DIR, "src", "lambdas", "processor.ts"),
      handler: "handler",
      depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
      architecture: aws_lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.minutes(5),
      environment: {
        ...env,
        OCR_MODEL_ID: ocrModelId,
        MAX_DOC_BYTES: "102400",
      },
      bundling: {
        ...commonBundling,
        // sharp ships native binaries: esbuild alone would pull darwin ones.
        // Bundling inside Docker (arm64 container on this Apple Silicon Mac)
        // yields linux-arm64 binaries matching the Lambda architecture.
        nodeModules: ["sharp"],
        forceDockerBundling: true,
      },
      logGroup: processorLog,
    });
    bucket.grantReadWrite(processor);
    table.grantFullAccess(processor);
    processor.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [modelArn, `arn:${this.partition}:bedrock:${this.region}::foundation-model/*`],
      }),
    );

    const apiFn = (
      constructId: string,
      file: string,
      extras: Omit<aws_lambda_nodejs.NodejsFunctionProps, "entry" | "handler" | "runtime" | "depsLockFilePath" | "bundling"> = {},
    ) =>
      new aws_lambda_nodejs.NodejsFunction(this, constructId, {
        runtime: aws_lambda.Runtime.NODEJS_26_X,
        entry: path.join(BACKEND_DIR, "src", "lambdas", `${file}.ts`),
        handler: "handler",
        depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
        architecture: aws_lambda.Architecture.X86_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        environment: env,
        bundling: commonBundling,
        logGroup: apiLog,
        ...extras,
      });

    // ----------------------------------------------- embedding pipeline
    // Stream-fed embedder (chat/search step 1). ARM64 (no native deps);
    // one bedrock call per record.
    const VECTOR_INDEX_NAME = "recipeVectors";
    const embedEnv = {
      ...env,
      EMBED_MODEL_ID: embedModelId,
      VECTOR_INDEX_NAME,
    };
    const embedRecipe = new aws_lambda_nodejs.NodejsFunction(this, "EmbedRecipe", {
      runtime: aws_lambda.Runtime.NODEJS_26_X,
      entry: path.join(BACKEND_DIR, "src", "lambdas", "embed-recipe.ts"),
      handler: "handler",
      depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
      architecture: aws_lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(120),
      environment: embedEnv,
      bundling: commonBundling,
      logGroup: weekLog("EmbedRecipeLog"),
    });
    table.grantWriteData(embedRecipe);
    table.grantStreamRead(embedRecipe);
    embedRecipe.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [embedModelArn],
      }),
    );

    // Persistence for embedding records that keep failing after bounded
    // retries (scripts/backfill-embed.mjs re-embeds whatever lands here).
    const embedDlq = new sqs.Queue(this, "EmbedDlq", {
      retentionPeriod: Duration.days(14),
    });
    new aws_lambda.EventSourceMapping(this, "EmbedStreamMapping", {
      target: embedRecipe,
      eventSourceArn: table.tableStreamArn,
      startingPosition: aws_lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 10,
      retryAttempts: 2,
      maxRecordAge: Duration.hours(2),
      // NOTE: no maxConcurrency here — CDK translates it into ScalingConfig,
      // which Lambda accepts only for SQS event sources (stream mappings
      // reject it with "Unsupported ScalingConfig parameter"). DynamoDB
      // stream concurrency is naturally bounded at one batch per shard.
      reportBatchItemFailures: true,
      onFailure: new SqsDlq(embedDlq),
    });
    // No SNS fanout yet: the alarm surfaces in CloudWatch for triage.
    new cloudwatch.Alarm(this, "EmbedDlqAlarm", {
      metric: embedDlq.metric("ApproximateNumberOfMessagesVisible"),
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      alarmDescription: "Recipe embedding records keep failing — run scripts/backfill-embed.mjs",
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Semantic search endpoint (the vector index is queried with the verified
    // sub as vecOwner; IAM LeadingKeys does not cover SearchVectors).
    // SearchVectors must be granted on the INDEX ARN, not just the table ARN —
    // the table-only scope produced AccessDeniedException on the first deploy.
    const vectorIndexArn = `arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/${table.tableName}/index/*`;
    const searchSemantic = apiFn("SearchSemantic", "search-semantic", {
      environment: embedEnv,
      timeout: Duration.seconds(20),
    });
    table.grantReadData(searchSemantic);
    searchSemantic.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["dynamodb:SearchVectors"],
        resources: [table.tableArn, vectorIndexArn],
      }),
    );
    searchSemantic.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [embedModelArn],
      }),
    );

    const uploadUrl = apiFn("UploadUrl", "upload-url");
    const downloadUrls = apiFn("DownloadUrls", "download-urls");
    const createRecipe = apiFn("CreateRecipe", "create-recipe", {
      environment: {
        ...env,
        PROCESSOR_FUNCTION_NAME: processor.functionName,
      },
      timeout: Duration.seconds(15),
    });
    const manifest = apiFn("Manifest", "manifest");
    const getRecipe = apiFn("GetRecipe", "get-recipe");
    const deleteRecipe = apiFn("DeleteRecipe", "delete-recipe");
    const madeRecipe = apiFn("MadeRecipe", "made-recipe");
    const updateRecipe = apiFn("UpdateRecipe", "update-recipe");

    // Internal tool layer (chat steps 3-5): invoked by the chat Lambda and,
    // later, the voice proxy — never routed on the public API. It is the
    // ONLY data path a model session has; scoping lives in the handler.
    const recipeTools = new aws_lambda_nodejs.NodejsFunction(this, "RecipeTools", {
      runtime: aws_lambda.Runtime.NODEJS_26_X,
      entry: path.join(BACKEND_DIR, "src", "lambdas", "recipe-tools.ts"),
      handler: "handler",
      depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
      architecture: aws_lambda.Architecture.X86_64,
      memorySize: 512,
      timeout: Duration.seconds(15),
      environment: { ...env, EMBED_MODEL_ID: embedModelId, VECTOR_INDEX_NAME: "recipeVectors" },
      bundling: commonBundling,
      logGroup: weekLog("RecipeToolsLog"),
    });
    table.grantReadWriteData(recipeTools);
    recipeTools.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["dynamodb:SearchVectors"],
        resources: [table.tableArn, vectorIndexArn],
      }),
    );
    recipeTools.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [embedModelArn],
      }),
    );

    // Text chat (chat step 4): NO table/IAM data access at all — every data
    // read/write goes through recipe-tools with the verified sub.
    const envChat = { ...env, CHAT_MODEL_ID: chatModelId, TOOLS_FUNCTION_NAME: recipeTools.functionName };
    const chat = apiFn("Chat", "chat", {
      environment: envChat,
      timeout: Duration.seconds(25), // HTTP API integration cap is 29 s
      memorySize: 512,
    });
    chat.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        // Inference-profile calls route to the underlying regional
        // foundation model, which IAM checks separately — a profile-only
        // grant yields AccessDeniedException on the routed model id, and
        // the us.* profile pool spans us-east-1/us-east-2/us-west-2, so the
        // wildcard is on the region too (verified live: an us-east-2 denial).
        resources: [chatModelArn, chatProfileArn, `arn:${this.partition}:bedrock:*::foundation-model/*`],
      }),
    );
    recipeTools.grantInvoke(chat);

    for (const fn of [uploadUrl, downloadUrls, createRecipe, manifest, getRecipe, deleteRecipe, madeRecipe, updateRecipe]) {
      table.grantReadWriteData(fn);
    }
    // Presigning is local, but S3 evaluates the signing credentials' IAM
    // policy when a presigned POST/GET is used: upload-url needs PutObject
    // for the presigned POST, get-recipe/download-urls need GetObject.
    bucket.grantPut(uploadUrl);
    bucket.grantRead(getRecipe);
    bucket.grantRead(downloadUrls);
    bucket.grantRead(createRecipe); // HeadObject-validates each image
    // create-recipe kicks off the async OCR run (processor.grantInvoke puts
    // lambda:InvokeFunction on create-recipe's role).
    processor.grantInvoke(createRecipe);

    // ------------------------------------------------------------------- API
    const httpApi = new apigwv2.HttpApi(this, "Api", {
      apiName: "saucy-chef-mvp",
      defaultAuthorizer: new HttpUserPoolAuthorizer("CogAuth", userPool, {
        userPoolClients: [client],
      }),
      corsPreflight: {
        allowOrigins: allowedOrigins,
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.PUT, apigwv2.CorsHttpMethod.DELETE],
        allowHeaders: ["Authorization", "Content-Type"],
        // A wildcard origin cannot be paired with allowCredentials.
        allowCredentials: !allowedOrigins.includes("*"),
        maxAge: Duration.hours(1),
      },
    });

    const addRoute = (constructId: string, routeKey: apigwv2.HttpRouteKey, fn: aws_lambda.IFunction) =>
      new apigwv2.HttpRoute(this, constructId, {
        httpApi,
        routeKey,
        integration: new HttpLambdaIntegration(`${constructId}-int`, fn),
      });

    addRoute("RouteUploadUrl", apigwv2.HttpRouteKey.with("/images/upload-url", HttpMethod.POST), uploadUrl);
    addRoute("RouteDownloadUrls", apigwv2.HttpRouteKey.with("/images/download-urls", HttpMethod.POST), downloadUrls);
    addRoute("RouteCreateRecipe", apigwv2.HttpRouteKey.with("/recipes", HttpMethod.POST), createRecipe);
    addRoute("RouteManifest", apigwv2.HttpRouteKey.with("/recipes/manifest", HttpMethod.GET), manifest);
    addRoute("RouteGetRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}", HttpMethod.GET), getRecipe);
    addRoute("RouteDeleteRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}", HttpMethod.DELETE), deleteRecipe);
    addRoute("RouteMadeRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}/made", HttpMethod.POST), madeRecipe);
    addRoute("RouteSearchSemantic", apigwv2.HttpRouteKey.with("/search/semantic", HttpMethod.POST), searchSemantic);
    addRoute("RouteUpdateRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}", HttpMethod.PUT), updateRecipe);
    addRoute("RouteChat", apigwv2.HttpRouteKey.with("/chat", HttpMethod.POST), chat);

    // ------------------------------------------- voice step 5 (full track)
    // WSS → ALB → ECS Fargate proxy (voice-proxy/): Lambda cannot hold a
    // duplex audio stream; API Gateway WebSockets cannot pass raw frames
    // both directions. The proxy verifies the Cognito JWT itself (JWKS) and
    // holds the Nova 2 Sonic bidirectional stream; every tool call still
    // goes through recipe-tools with the verified sub.
    // COST: always-on ~1 task (0.25 vCPU) + internet-facing ALB ≈ $25-30/mo.
    const voiceDomain = "voice.saucy-chef.dnix.us";
    const zone = aws_route53.HostedZone.fromLookup(this, "DnixZone", { domainName: "dnix.us" });
    // DnsValidatedCertificate is deprecated in favor of Certificate, but the
    // L2 Certificate in this CDK version exposes no public validationRecords
    // to wire into Route53 — this class creates + validates the DNS records
    // itself, which is what we need for an ALB-backed WSS listener.
    const voiceCert = new aws_acm.DnsValidatedCertificate(this, "VoiceCert", {
      domainName: voiceDomain,
      hostedZone: zone,
      region: this.region,
    });

    const voiceVpc = new aws_ec2.Vpc(this, "VoiceVpc", { maxAzs: 2, natGateways: 0 });
    const voiceCluster = new aws_ecs.Cluster(this, "VoiceCluster", { vpc: voiceVpc });
    const voiceTaskRole = new aws_iam.Role(this, "VoiceProxyTaskRole", {
      assumedBy: new aws_iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    });
    voiceTaskRole.addToPolicy(
      new aws_iam.PolicyStatement({
        // Nova 2 Sonic is in-region only (no inference profile) — the
        // bidirectional API is covered by bedrock:InvokeModel.
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [
          `arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.nova-2-sonic-v1:0`,
          `arn:${this.partition}:bedrock:*::foundation-model/amazon.nova-2-sonic-v1:0`,
        ],
      }),
    );
    recipeTools.grantInvoke(voiceTaskRole);
    const voiceLog = new logs.LogGroup(this, "VoiceProxyLog", {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const voiceTaskDef = new aws_ecs.FargateTaskDefinition(this, "VoiceProxyTask", {
      cpu: 512,
      memoryLimitMiB: 1024, // 512 was OOM-killed mid-session (live, 2026-12-29)
      taskRole: voiceTaskRole,
      runtimePlatform: {
        cpuArchitecture: aws_ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: aws_ecs.OperatingSystemFamily.LINUX,
      },
    });
    // The image is pushed to ECR directly by infra/scripts/deploy-voice-image.sh
    // (buildx --provenance=false): Docker 29's containerd store always
    // produces manifest-index images that the CDK asset publisher's legacy
    // `docker push` cannot publish. Import the (script-created) repo.
    const voiceProxyRepo = aws_ecr.Repository.fromRepositoryName(this, "VoiceProxyRepoImage", "saucy-chef-voice-proxy");
    voiceTaskDef.addContainer("VoiceProxy", {
      image: aws_ecs.ContainerImage.fromEcrRepository(voiceProxyRepo, "current"),
      portMappings: [{ containerPort: 8080, protocol: aws_ecs.Protocol.TCP }],
      environment: {
        PORT: "8080",
        MODEL_ID: "amazon.nova-2-sonic-v1:0",
        COGNITO_ISSUER: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
        COGNITO_CLIENT_ID: client.userPoolClientId,
        TOOLS_FUNCTION_NAME: recipeTools.functionName,
      },
      logging: aws_ecs.LogDriver.awsLogs({ streamPrefix: "voice-proxy", logGroup: voiceLog }),
    });
    const voiceAlbSg = new aws_ec2.SecurityGroup(this, "VoiceAlbSg", { vpc: voiceVpc });
    voiceAlbSg.addIngressRule(aws_ec2.Peer.anyIpv4(), aws_ec2.Port.tcp(443), "voice wss from anywhere (JWT-checked in the proxy)");
    const voiceSvcSg = new aws_ec2.SecurityGroup(this, "VoiceSvcSg", { vpc: voiceVpc });
    voiceSvcSg.addIngressRule(voiceAlbSg, aws_ec2.Port.tcp(8080), "proxy traffic from the ALB only");
    const voiceService = new aws_ecs.FargateService(this, "VoiceService", {
      cluster: voiceCluster,
      taskDefinition: voiceTaskDef,
      desiredCount: 1,
      vpcSubnets: { subnetType: aws_ec2.SubnetType.PUBLIC },
      securityGroups: [voiceSvcSg],
      assignPublicIp: true,
    });
    const voiceAlb = new aws_elasticloadbalancingv2.ApplicationLoadBalancer(this, "VoiceAlb", {
      vpc: voiceVpc,
      internetFacing: true,
      securityGroup: voiceAlbSg,
    });
    const voiceTarget = voiceAlb
      .addListener("VoiceHttps", {
        port: 443,
        protocol: aws_elasticloadbalancingv2.ApplicationProtocol.HTTPS,
        certificates: [{ certificateArn: voiceCert.certificateArn }],
      })
      .addTargets("VoiceTargets", {
        port: 8080,
        protocol: aws_elasticloadbalancingv2.ApplicationProtocol.HTTP,
        healthCheck: { path: "/healthz", healthyThresholdCount: 2, unhealthyThresholdCount: 4 },
        deregistrationDelay: Duration.seconds(10),
        targets: [voiceService],
      });
    // voice.<domain> → ALB (alias A record).
    new aws_route53.ARecord(this, "VoiceAliasRecord", {
      zone,
      recordName: voiceDomain,
      target: aws_route53.RecordTarget.fromAlias(new aws_route53_targets.LoadBalancerTarget(voiceAlb)),
    });
    // --------------------------------------------------------------- outputs
    // CfnOutput ids match infra/outputs.json keys exactly (deploy uses
    // `cdk deploy --outputs-file` and scripts/write-outputs.js flattens them).
    const out = (key: string, value: string) =>
      new CfnOutput(this, key, { value, exportName: `saucy-chef-mvp-${key}` });
    out("apiUrl", httpApi.url!);
    out("userPoolId", userPool.userPoolId);
    out("userPoolWebClientId", client.userPoolClientId);
    out("webOrigin", webOriginOutput);
    out("bucket", bucket.bucketName);
    out("tableName", table.tableName);
    out("voiceWsUrl", `wss://${voiceDomain}`);
    // Not copied into outputs.json (contract keys are fixed); picked up by
    // write-outputs.mjs for infra/build/amplify.json (deploy-frontend.sh).
    out("amplifyAppId", amplifyApp.attrAppId);
  }

  get amplifyBranch(): amplify.CfnBranch {
    return this.node.findChild("MainBranch") as amplify.CfnBranch;
  }
}
